// covers: function:parseReScope, function:codekbScopeFingerprint, function:codekbStoreIsCurrent, function:gitIgnoredPaths, function:indexTree, function:withIndexListing, function:stageTrackedIgnored, function:gitAlternateEntry, function:scopePathCovered, function:codekbFingerprintExcludes, function:aidlcRootIntegrations, subcommand:aidlc-utility:codekb-scope-diff, subcommand:aidlc-utility:codekb-publish
//
// t248 — codekb scope guard (deterministic, no-LLM). Pins the reverse-
// engineering rerun guard at two layers:
//
//   1. The PURE lib helpers (imported in-process from the shipped dist tree):
//      parseReScope (the fenced-yaml Scope of Analysis block in
//      reverse-engineering-timestamp.md), codekbScopeFingerprint (temp-index
//      `git write-tree` over the analyzed paths — content-addressed, so an
//      edit flips it and a revert restores it), codekbScopeSnapshot (the same
//      fingerprint plus its manifest, the temp index's `ls-files -s -z`),
//      codekbScopeChangedFiles (the STALE delta: the manifest publish
//      recorded, trusted only when codekbScopeManifestTree rebuilds the stored
//      fingerprint from it, diffed against the current snapshot's manifest;
//      no or unproven manifest -> null, never a wrong delta), and
//      scopePathCovered (the compare mode's literal/dir-prefix coverage test).
//   2. The `codekb-scope-diff` UTILITY VERB (spawned as the real CLI surface):
//      status verdicts NO_STORE / CURRENT / STALE / UNVERIFIED / UNKNOWN_SCOPE,
//      compare verdicts COVERS / NARROWER (+ the exact discard list), and the
//      --mint fingerprint printer the stage's Step 3 pastes from — each with
//      --json shape — and codekb-publish recording the manifest the next STALE
//      verdict's changed_files (--json only) is computed from.
//
// MECHANISM = cli (the subcommand claim needs a SPAWNED tool to prove routing;
// the function claims clear `none` via the in-process imports).
//
// FIXTURE DISCIPLINE mirrors t182: a fresh temp project per case
// (createTestProject), cleaned in afterAll. The fingerprint cases additionally
// `git init` the temp project — codekbScopeFingerprint returns null outside a
// work tree, which is itself a pinned case (UNVERIFIED, never a false verdict).

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, delimiter, dirname, join, relative, resolve } from "node:path";
import {
  cleanupTestProject,
  createTestProject,
  DEFAULT_SPACE,
  resetAidlcEnv,
  seededAuditShard,
  seededRecordDir,
  seededStateFile,
} from "../harness/fixtures.ts";
import {
  aidlcRootIntegrations,
  codekbFingerprintExcludes,
  codekbScopeFingerprint,
  codekbStoreIsCurrent,
  gitAlternateEntry,
  parseReScope,
  scopePathCovered,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  type CodekbScopeSnapshot,
  codekbScopeChangedFiles,
  codekbScopeManifestTree,
  codekbScopeSnapshot,
  writeCodekbScopeManifest,
} from "../../dist/claude/.claude/tools/aidlc-utility.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const REPO_ROOT = join(import.meta.dir, "..", "..");
const UTILITY = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-utility.ts");
const CODEKB_ARTIFACTS = [
  "api-documentation.md",
  "architecture.md",
  "business-overview.md",
  "code-quality-assessment.md",
  "code-structure.md",
  "component-inventory.md",
  "dependencies.md",
  "reverse-engineering-timestamp.md",
  "technology-stack.md",
];
const SHA1_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

resetAidlcEnv();

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) cleanupTestProject(d);
});

function freshProject(): string {
  const proj = createTestProject();
  tempDirs.push(proj);
  return proj;
}

function gitInit(dir: string): void {
  const r = spawnSync("git", ["init", "-q", dir], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" });
  expect(r.status).toBe(0);
}

function git(dir: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dir, ...args], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout;
}

// The loose objects in the repository's own store, as "xx/rest" names.
function looseObjects(dir: string): string[] {
  const objects = join(dir, ".git", "objects");
  return readdirSync(objects)
    .filter((fan) => /^[0-9a-f]{2}$/.test(fan))
    .flatMap((fan) => readdirSync(join(objects, fan)).map((name) => `${fan}/${name}`));
}

// Take write access away from the repository's own store (the folder and
// its fan-out dirs), as a harness sandbox does, run fn, and give it back.
function withReadOnlyStore<T>(dir: string, fn: () => T): T {
  const objects = join(dir, ".git", "objects");
  const dirs = [objects, ...readdirSync(objects).map((entry) => join(objects, entry))];
  for (const d of dirs) chmodSync(d, 0o555);
  try {
    return fn();
  } finally {
    for (const d of dirs) chmodSync(d, 0o755);
  }
}

// A read-only bit on a folder does not stop file creation on Windows, and
// root ignores it everywhere.
const STORE_CAN_BE_READ_ONLY = process.platform !== "win32" && (process.getuid?.() ?? 1) !== 0;

const childEnv = (): NodeJS.ProcessEnv => {
  const e = { ...process.env };
  delete e.AWS_AIDLC_DEFAULT_SCOPE;
  return e;
};

// A valid scope block body (the shape re-artifacts.md templates and the
// architect writes at Step 3), parameterised for the cases below.
function timestampBody(opts: {
  kind?: string;
  intent?: string;
  fingerprint?: string;
  analyzedPaths?: string[];
  components?: string[];
  version?: string;
}): string {
  const paths = (opts.analyzedPaths ?? ["src/payments/"]).map((p) => `    - ${p}`).join("\n");
  const comps = (opts.components ?? ["payment-gateway"]).map((c) => `    - ${c}`).join("\n");
  return [
    "# Reverse Engineering Timestamp",
    "",
    "## Run Record",
    "",
    "- Date: 2026-07-27",
    "",
    "## Scope of Analysis",
    "",
    "```yaml",
    `scope_version: ${opts.version ?? "1"}`,
    `kind: ${opts.kind ?? "partial"}`,
    `intent: ${opts.intent ?? "fix-payment-timeout"}`,
    ...(opts.fingerprint !== undefined ? [`fingerprint: ${opts.fingerprint}`] : []),
    "analyzed:",
    "  paths:",
    paths,
    "  components:",
    comps,
    "shallow:",
    "  paths:",
    "    - src/",
    "```",
    "",
  ].join("\n");
}

// Write a store timestamp for the project's basename-keyed repo dir (0
// recorded repos → codekbRepoName === basename, matching t182's discipline).
function seedStore(proj: string, body: string): string {
  const repo = basename(proj);
  const dir = join(proj, "aidlc", "spaces", DEFAULT_SPACE, "codekb", repo);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "reverse-engineering-timestamp.md");
  writeFileSync(p, body);
  return p;
}

// The plain STALE answer for timestampBody()'s defaults: the stage reads it into
// its chat, so it never carries the file list, known or not.
const PLAIN_STALE =
  "STALE: the analyzed paths have changed since the store was built (intent: fix-payment-timeout):\n  - src/payments/\n";

// Record the manifest publish would have written beside the store.
function seedManifest(proj: string, snapshot: CodekbScopeSnapshot | null): void {
  expect(snapshot).not.toBeNull();
  writeCodekbScopeManifest(proj, basename(proj), (snapshot as CodekbScopeSnapshot).manifest, DEFAULT_SPACE);
}

function runVerb(proj: string, ...args: string[]) {
  return runVerbFrom(process.cwd(), proj, ...args);
}

function runVerbFrom(cwd: string, proj: string, ...args: string[]) {
  return spawnSync(
    BUN,
    [UTILITY, "codekb-scope-diff", "--project-dir", proj, ...args],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: childEnv(), cwd },
  );
}

// ============================================================================
// 1. parseReScope — the block parser.
// ============================================================================
describe("t248 parseReScope — scope block parsing", () => {
  test("valid partial block parses: kind/intent/fingerprint/paths/components", () => {
    const r = parseReScope(timestampBody({ fingerprint: "abc123" }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.scope.kind).toBe("partial");
    expect(r.scope.intent).toBe("fix-payment-timeout");
    expect(r.scope.fingerprint).toBe("abc123");
    expect(r.scope.analyzedPaths).toEqual(["src/payments/"]);
    expect(r.scope.analyzedComponents).toEqual(["payment-gateway"]);
    expect(r.scope.shallowPaths).toEqual(["src/"]);
  });

  test("no block → absent (the legacy-store case)", () => {
    const r = parseReScope("# Timestamp\n\n- Date: 2026-07-27\n");
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("absent");
  });

  test("a non-scope yaml fence earlier in the body does not shadow the block", () => {
    const decoy = "```yaml\nunits:\n  - name: x\n```\n\n";
    const r = parseReScope(decoy + timestampBody({}));
    expect(r.ok).toBe(true);
  });

  test("unknown scope_version → malformed (future writers are not half-read)", () => {
    const r = parseReScope(timestampBody({ version: "2" }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("malformed");
  });

  test("kind: partial with no analyzed paths → malformed", () => {
    const body = timestampBody({}).replace(/^ {4}- src\/payments\/$/m, "");
    const r = parseReScope(body);
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("malformed");
  });

  test("kind: full without explicit repository-root coverage → malformed", () => {
    const r = parseReScope(timestampBody({ kind: "full", analyzedPaths: ["src/"] }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("malformed");
    expect(r.detail).toContain("analyzed.paths must include ./");
  });

  test("kind: full with repository-root coverage parses", () => {
    const r = parseReScope(timestampBody({ kind: "full", analyzedPaths: ["./"] }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.scope.kind).toBe("full");
    expect(r.scope.analyzedPaths).toEqual(["./"]);
  });

  test("kind: partial cannot claim repository-root coverage", () => {
    const r = parseReScope(timestampBody({ kind: "partial", analyzedPaths: ["./"] }));
    expect(r.ok).toBe(false);
    if (r.ok) return;
    expect(r.reason).toBe("malformed");
    expect(r.detail).toContain("requires kind: full");
  });

  test("fingerprint: unknown parses as null (the non-git mint output)", () => {
    const r = parseReScope(timestampBody({ fingerprint: "unknown" }));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.scope.fingerprint).toBeNull();
  });
});

// ============================================================================
// 2. codekbScopeFingerprint — content-addressed, revert-stable, null off-git.
// ============================================================================
describe("t248 codekbScopeFingerprint — scoped write-tree", () => {
  test("stable across calls; flips on edit; restores on revert", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    const f = join(proj, "src", "payments", "gw.ts");
    writeFileSync(f, "export const a = 1;\n");
    const fp1 = codekbScopeFingerprint(proj, ["src/payments/"]);
    expect(fp1).not.toBeNull();
    expect(codekbScopeFingerprint(proj, ["src/payments/"])).toBe(fp1);
    writeFileSync(f, "export const a = 2;\n");
    const fp2 = codekbScopeFingerprint(proj, ["src/payments/"]);
    expect(fp2).not.toBeNull();
    expect(fp2).not.toBe(fp1);
    writeFileSync(f, "export const a = 1;\n");
    expect(codekbScopeFingerprint(proj, ["src/payments/"])).toBe(fp1);
  });

  test("a change OUTSIDE the scoped paths does not move the fingerprint", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    mkdirSync(join(proj, "src", "auth"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    writeFileSync(join(proj, "src", "auth", "login.ts"), "b\n");
    const fp1 = codekbScopeFingerprint(proj, ["src/payments/"]);
    writeFileSync(join(proj, "src", "auth", "login.ts"), "b changed\n");
    expect(codekbScopeFingerprint(proj, ["src/payments/"])).toBe(fp1);
  });

  test("lone-repo exclusions are omitted beside narrow scopes", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    mkdirSync(join(proj, "src", "auth"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "payments\n");
    writeFileSync(join(proj, "src", "auth", "login.ts"), "auth\n");

    const payments = codekbScopeFingerprint(proj, ["./src/payments/"], ["aidlc"]);
    const auth = codekbScopeFingerprint(proj, ["src/auth/"], ["aidlc"]);
    expect(payments).not.toBeNull();
    expect(auth).not.toBeNull();
    expect(payments).not.toBe(SHA1_EMPTY_TREE);
    expect(auth).not.toBe(SHA1_EMPTY_TREE);
    expect(payments).not.toBe(auth);
    expect(payments).toBe(codekbScopeFingerprint(proj, ["./src/payments/"]));
    expect(auth).toBe(codekbScopeFingerprint(proj, ["src/auth/"]));
  });

  test("root exclusions ignore framework edits but retain scoped source edits", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "aidlc"), { recursive: true });
    const source = join(proj, "src", "app.ts");
    const generated = join(proj, "aidlc", "state.md");
    writeFileSync(source, "source one\n");
    writeFileSync(generated, "state one\n");

    const fp1 = codekbScopeFingerprint(proj, ["./"], [".\\aidlc\\"]);
    expect(fp1).not.toBeNull();
    writeFileSync(generated, "state two\n");
    expect(codekbScopeFingerprint(proj, ["./"], [".\\aidlc\\"])).toBe(fp1);
    writeFileSync(source, "source two\n");
    const fp2 = codekbScopeFingerprint(proj, ["./"], [".\\aidlc\\"]);
    expect(fp2).not.toBeNull();
    expect(fp2).not.toBe(fp1);
  });

  // A file committed with `git add -f`, or before the rule that ignores it was
  // written, is code like any other tracked file (#4645).
  function trackedIgnoredProject(): string {
    const proj = freshProject();
    gitInit(proj);
    const files: Record<string, string> = {
      ".gitignore": "*.xml\n.clang-format\ngen/\n!keep.xml\n",
      "src/a.cpp": "int a;\n",
      "src/.clang-format": "ColumnLimit: 80\n",
      "fixtures/case.xml": "<a/>\n",
      "gen/deep/table.c": "int t;\n",
    };
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(proj, path)), { recursive: true });
      writeFileSync(join(proj, path), text);
    }
    git(proj, "add", "-f", "--", ...Object.keys(files));
    return proj;
  }

  test("an edit to a tracked file an ignore rule matches moves the fingerprint, and a revert restores it (#4645)", () => {
    const proj = trackedIgnoredProject();
    const cases: Array<[string, string]> = [
      ["src", "src/.clang-format"],
      ["src/", "src/.clang-format"],
      ["./", "src/.clang-format"],
      ["fixtures", "fixtures/case.xml"],
      ["fixtures/case.xml", "fixtures/case.xml"],
      ["gen", "gen/deep/table.c"],
      ["gen/deep/", "gen/deep/table.c"],
    ];
    for (const [scope, file] of cases) {
      const before = codekbScopeFingerprint(proj, [scope]);
      expect(before, scope).toMatch(/^[0-9a-f]{40,64}$/);
      const text = readFileSync(join(proj, file), "utf-8");
      writeFileSync(join(proj, file), `${text}changed\n`);
      expect(codekbScopeFingerprint(proj, [scope]), scope).not.toBe(before);
      writeFileSync(join(proj, file), text);
      expect(codekbScopeFingerprint(proj, [scope]), scope).toBe(before);
    }
    // A named ignored file beside an ordinary folder takes neither away.
    const mixed = codekbScopeFingerprint(proj, ["src", "fixtures/case.xml"]);
    expect(mixed).not.toBe(codekbScopeFingerprint(proj, ["src"]));
    // Over exactly the tracked files, the fingerprint is git's own tree.
    expect(codekbScopeFingerprint(proj, [".gitignore", "src", "fixtures", "gen"])).toBe(git(proj, "write-tree").trim());
  });

  test("an untracked ignored file stays out, and a named one is still a failure (#4645)", () => {
    const proj = trackedIgnoredProject();
    const scopes = ["./", "src", "fixtures", "gen"];
    const before = scopes.map((scope) => codekbScopeFingerprint(proj, [scope]));
    for (const path of ["src/local.xml", "fixtures/local.xml", "gen/deep/local.c", "gen/local.c"]) {
      writeFileSync(join(proj, path), "local\n");
    }
    expect(scopes.map((scope) => codekbScopeFingerprint(proj, [scope]))).toEqual(before);
    expect(codekbScopeFingerprint(proj, ["src/local.xml"])).toBeNull();
    expect(codekbScopeFingerprint(proj, ["fixtures/case.xml", "src/local.xml"])).toBeNull();
    // An excluded folder keeps its tracked files out too.
    expect(codekbScopeFingerprint(proj, ["./"], ["gen"])).not.toBe(before[0]);
    expect(codekbScopeFingerprint(proj, ["gen"], ["gen/deep"])).toBeNull();
  });

  test("where git cannot stage the scope, tracked ignored files do not make a fingerprint of their own (#4645)", () => {
    const proj = trackedIgnoredProject();
    // `git add` stops at a repository with no commit, and stages nothing.
    mkdirSync(join(proj, "src", "nested"));
    gitInit(join(proj, "src", "nested"));
    expect(spawnSync("git", ["add", "-A", "--dry-run", "--", "src"], { cwd: proj }).status).not.toBe(0);
    for (const scope of [["./"], ["src"], ["src", "fixtures/case.xml"]]) {
      expect(codekbScopeFingerprint(proj, scope), scope.join()).toBeNull();
    }
    expect(codekbScopeFingerprint(proj, ["fixtures/case.xml"])).toMatch(/^[0-9a-f]{40,64}$/);
  });

  test("a long list of tracked ignored files counts to the last one (#4645)", () => {
    const proj = trackedIgnoredProject();
    const files = Array.from({ length: 1500 }, (_, at) => `fixtures/a-rather-long-folder-name-for-a-fixture/case-${at}.xml`);
    mkdirSync(dirname(join(proj, files[0])));
    for (const file of files) writeFileSync(join(proj, file), "<a/>\n");
    git(proj, "add", "-f", "--", "fixtures");
    expect(codekbScopeFingerprint(proj, [".gitignore", "src", "fixtures", "gen"])).toBe(git(proj, "write-tree").trim());
    const before = codekbScopeFingerprint(proj, ["./"]);
    writeFileSync(join(proj, files[files.length - 1]), "<b/>\n");
    expect(codekbScopeFingerprint(proj, ["./"])).not.toBe(before);
  });

  test("a tracked ignored file that is deleted, or replaced by a folder, is left out without failing the scope (#4645)", () => {
    const proj = trackedIgnoredProject();
    rmSync(join(proj, "src", ".clang-format"));
    const deleted = codekbScopeFingerprint(proj, ["src"]);
    expect(deleted).toMatch(/^[0-9a-f]{40,64}$/);
    mkdirSync(join(proj, "src", ".clang-format"));
    writeFileSync(join(proj, "src", ".clang-format", "note.txt"), "note\n");
    expect(codekbScopeFingerprint(proj, ["src"])).toBe(deleted);
    rmSync(join(proj, "fixtures", "case.xml"));
    expect(codekbScopeFingerprint(proj, ["fixtures/case.xml"])).toBeNull();
  });

  test.skipIf(process.platform === "win32")("a tracked ignored file now reached through a link is left out without failing the scope (#4645)", () => {
    const proj = trackedIgnoredProject();
    renameSync(join(proj, "gen", "deep"), join(proj, "moved"));
    symlinkSync("../moved", join(proj, "gen", "deep"));
    expect(codekbScopeFingerprint(proj, ["./"])).toMatch(/^[0-9a-f]{40,64}$/);
  });

  test("a person's own ignore list does not change the fingerprint of tracked files (#4645)", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, ".vscode"));
    mkdirSync(join(proj, "src"));
    writeFileSync(join(proj, ".vscode", "tasks.json"), "{}\n");
    writeFileSync(join(proj, "src", "a.ts"), "export const a = 1;\n");
    git(proj, "add", "-A");
    const before = codekbScopeFingerprint(proj, ["./"]);
    const theirs = join(proj, ".git", "their-global-ignore");
    writeFileSync(theirs, ".vscode/\n");
    git(proj, "config", "core.excludesFile", theirs);
    expect(codekbScopeFingerprint(proj, ["./"])).toBe(before);
  });

  test("with no tracked ignored file the fingerprint is the tree of `git add -A` into an empty index (#4645)", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"));
    writeFileSync(join(proj, ".gitignore"), "*.log\n");
    writeFileSync(join(proj, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(proj, "src", "run.log"), "local\n");
    git(proj, "add", "-A", "--", "src");
    const scratch = join(proj, ".git", "empty-index");
    const env = { ...process.env, GIT_INDEX_FILE: scratch };
    expect(spawnSync("git", ["add", "-A", "--", "src"], { cwd: proj, env }).status).toBe(0);
    const tree = spawnSync("git", ["write-tree"], { cwd: proj, env, encoding: "utf-8" }).stdout.trim();
    expect(codekbScopeFingerprint(proj, ["src"])).toBe(tree);
  });

  test("a project in a folder of its repository counts its tracked ignored files too (#4645)", () => {
    const proj = trackedIgnoredProject();
    for (const [folder, scope, file] of [
      ["src", "./", ".clang-format"],
      ["src", ".clang-format", ".clang-format"],
      ["fixtures", "case.xml", "case.xml"],
    ]) {
      const inner = join(proj, folder);
      const before = codekbScopeFingerprint(inner, [scope]);
      expect(before, `${folder}: ${scope}`).toMatch(/^[0-9a-f]{40,64}$/);
      appendFileSync(join(inner, file), "changed\n");
      expect(codekbScopeFingerprint(inner, [scope]), `${folder}: ${scope}`).not.toBe(before);
    }
  });

  test("a store scanned before tracked ignored files counted is compared the way it was made, until its next scan (#4645)", () => {
    const proj = trackedIgnoredProject();
    // What an install made before: `git add -A` into an empty index.
    const env = { ...process.env, GIT_INDEX_FILE: join(proj, ".git", "empty-index") };
    expect(spawnSync("git", ["add", "-A", "--", "src"], { cwd: proj, env }).status).toBe(0);
    const old = spawnSync("git", ["write-tree"], { cwd: proj, env, encoding: "utf-8" }).stdout.trim();
    const verdict = () => JSON.parse(runVerb(proj, "--json").stdout).verdict;
    const scan = (fingerprint: string) => seedStore(proj, timestampBody({ fingerprint, analyzedPaths: ["src"] }));
    scan(old);
    expect(verdict()).toBe("CURRENT");
    expect(codekbStoreIsCurrent(proj)).toBe(true);
    writeFileSync(join(proj, "src", ".clang-format"), "ColumnLimit: 100\n");
    expect(verdict()).toBe("CURRENT");
    writeFileSync(join(proj, "src", "a.cpp"), "int b;\n");
    expect(verdict()).toBe("STALE");
    expect(codekbStoreIsCurrent(proj)).toBe(false);
    // The next scan counts them.
    scan(runVerb(proj, "--mint", "--paths", "src").stdout.trim());
    expect(verdict()).toBe("CURRENT");
    writeFileSync(join(proj, "src", ".clang-format"), "ColumnLimit: 120\n");
    expect(verdict()).toBe("STALE");
    expect(codekbStoreIsCurrent(proj)).toBe(false);
  });

  test.skipIf(process.platform === "win32")("a link in the place of the folder of a tracked ignored file counts as the link (#4645)", () => {
    const proj = trackedIgnoredProject();
    renameSync(join(proj, "fixtures"), join(proj, "moved"));
    mkdirSync(join(proj, "other"));
    symlinkSync("moved", join(proj, "fixtures"));
    const before = codekbScopeFingerprint(proj, ["./"]);
    expect(before).toMatch(/^[0-9a-f]{40,64}$/);
    rmSync(join(proj, "fixtures"));
    symlinkSync("other", join(proj, "fixtures"));
    expect(codekbScopeFingerprint(proj, ["./"])).not.toBe(before);
  });

  test("a named folder with nothing to stage does not take the fingerprint away (#4645)", () => {
    const proj = trackedIgnoredProject();
    mkdirSync(join(proj, "docs"));
    expect(codekbScopeFingerprint(proj, ["src", "docs"])).toBe(codekbScopeFingerprint(proj, ["src"]));
    writeFileSync(join(proj, "docs", "local.xml"), "<local/>\n");
    expect(codekbScopeFingerprint(proj, ["src", "docs"])).toBe(codekbScopeFingerprint(proj, ["src"]));
  });

  test("codekb-scope-diff turns STALE on an edit to a tracked ignored file (#4645)", () => {
    const proj = trackedIgnoredProject();
    const fingerprint = runVerb(proj, "--mint", "--paths", "src").stdout.trim();
    seedStore(proj, timestampBody({ fingerprint, analyzedPaths: ["src"] }));
    expect(JSON.parse(runVerb(proj, "--json").stdout).verdict).toBe("CURRENT");
    writeFileSync(join(proj, "src", ".clang-format"), "ColumnLimit: 100\n");
    expect(JSON.parse(runVerb(proj, "--json").stdout).verdict).toBe("STALE");
  });

  test("a root scope containing only its excluded directory stages nothing", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "aidlc"), { recursive: true });
    writeFileSync(join(proj, "aidlc", "state.md"), "state\n");

    expect(codekbScopeFingerprint(proj, ["./"], ["aidlc"])).toBeNull();
  });

  test("positives covered by exclusions are dropped, including all-dropped scopes", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "aidlc", "nested"), { recursive: true });
    writeFileSync(join(proj, "src", "app.ts"), "source\n");
    writeFileSync(join(proj, "aidlc", "nested", "state.md"), "state\n");

    const mixed = codekbScopeFingerprint(
      proj,
      ["src/", ".\\aidlc\\nested\\"],
      ["./aidlc/"],
    );
    expect(mixed).toBe(codekbScopeFingerprint(proj, ["src/"]));
    expect(
      codekbScopeFingerprint(proj, [".\\aidlc\\nested\\"], ["./aidlc/"]),
    ).toBeNull();
  });

  test("absolute analyzed paths remain invalid instead of becoming repository-relative", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "payments\n");

    expect(codekbScopeFingerprint(proj, ["/src/payments/"], ["aidlc"])).toBeNull();
  });

  test("non-git directory → null (callers report UNVERIFIED, never a verdict)", () => {
    const proj = freshProject(); // createTestProject does NOT git init
    expect(codekbScopeFingerprint(proj, ["src/"])).toBeNull();
  });

  test("empty path list → null", () => {
    const proj = freshProject();
    gitInit(proj);
    expect(codekbScopeFingerprint(proj, [])).toBeNull();
  });

  test("invalid or mixed valid/invalid pathspecs → null, never the empty-tree hash", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "a.ts"), "a\n");
    expect(codekbScopeFingerprint(proj, ["missing/"])).toBeNull();
    expect(codekbScopeFingerprint(proj, ["src/", "missing/"])).toBeNull();
  });

  // #4343: a scope whose git output outgrows the default 1 MiB spawn buffer.
  // Names stay short enough for Windows' 260-character path limit.
  const LARGE_SCOPE_FILES = 12_000;
  const DEFAULT_SPAWN_BUFFER = 1024 * 1024;
  function largeScopeProject(): string {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    const stem = "component_with_a_reasonably_long_name_".padEnd(90, "x");
    for (let i = 0; i < LARGE_SCOPE_FILES; i++) writeFileSync(join(proj, "src", `${stem}_${i}.ts`), "x\n");
    return proj;
  }
  // The scope's tree hash and what `git add` wrote to stderr, by hand in a
  // throwaway index.
  function handTree(proj: string): { tree: string; addStderr: number } {
    const index = join(proj, ".git", "t248-hand-index");
    const run = (...args: string[]) => {
      const r = spawnSync("git", ["-C", proj, ...args], {
        env: { ...process.env, GIT_INDEX_FILE: index },
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        maxBuffer: 256 * 1024 * 1024,
      });
      expect(r.status, r.stderr).toBe(0);
      return r;
    };
    try {
      const add = run("add", "-A", "--", "src/");
      return { tree: run("write-tree").stdout.trim(), addStderr: add.stderr.length };
    } finally {
      rmSync(index, { force: true });
    }
  }

  test("a scope whose file listing passes 1 MiB still gets its fingerprint (#4343)", () => {
    const proj = largeScopeProject();
    git(proj, "config", "core.autocrlf", "false");
    const listing = spawnSync("git", ["-C", proj, "ls-files", "-z", "-co", "--", "src/"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      maxBuffer: 256 * 1024 * 1024,
    });
    expect(listing.stdout.length).toBeGreaterThan(DEFAULT_SPAWN_BUFFER);
    const fp = codekbScopeFingerprint(proj, ["src/"]);
    expect(fp).not.toBeNull();
    expect(fp).toBe(handTree(proj).tree);
    // The verb the stage pastes from records it, never `unknown`.
    const mint = runVerb(proj, "--mint", "--paths", "src/");
    expect(mint.status, mint.stderr).toBe(0);
    expect(mint.stdout.trim()).toBe(fp as string);
  });

  test("a scope whose add warns past 1 MiB (core.autocrlf on LF files) still gets its fingerprint (#4343)", () => {
    const proj = largeScopeProject();
    git(proj, "config", "core.autocrlf", "true");
    // warn is git's default; a runner's global setting must not silence or fail the add.
    git(proj, "config", "core.safecrlf", "warn");
    const hand = handTree(proj);
    expect(hand.addStderr).toBeGreaterThan(DEFAULT_SPAWN_BUFFER);
    const fp = codekbScopeFingerprint(proj, ["src/"]);
    expect(fp).not.toBeNull();
    expect(fp).toBe(hand.tree);
  });

  test("a large scope with an unmatched pathspec is still a git failure → null (#4343)", () => {
    const proj = largeScopeProject();
    expect(codekbScopeFingerprint(proj, ["src/", "missing/"])).toBeNull();
  });

  // A git that fails one step of the mint: that failure still reads as one.
  test.skipIf(process.platform === "win32").each(["write-tree", "hash-object"])(
    "a failed %s on a large scope → null, never a fingerprint (#4343)",
    (step) => {
      const proj = largeScopeProject();
      const realGit = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf-8" }).stdout.trim();
      expect(realGit).not.toBe("");
      const shim = join(proj, ".git", "t248-git-shim");
      mkdirSync(shim);
      writeFileSync(
        join(shim, "git"),
        `#!/bin/sh\nif [ "$1" = ${step} ]; then echo "fatal: t248 ${step} failure" >&2; exit 128; fi\nexec '${realGit}' "$@"\n`,
      );
      chmodSync(join(shim, "git"), 0o755);
      const path = process.env.PATH;
      process.env.PATH = `${shim}${delimiter}${path ?? ""}`;
      try {
        expect(codekbScopeFingerprint(proj, ["src/"])).toBeNull();
      } finally {
        if (path === undefined) delete process.env.PATH;
        else process.env.PATH = path;
      }
      expect(codekbScopeFingerprint(proj, ["src/"])).not.toBeNull();
    },
  );

  // The empty tree differs by object format, so an empty scope must still be
  // null in a SHA-256 repository.
  const GIT_HAS_SHA256 =
    spawnSync("git", ["init", "-q", "--object-format=sha256", join(freshProject(), "probe")], { encoding: "utf-8" }).status === 0;
  test.skipIf(!GIT_HAS_SHA256)("a SHA-256 repository: a scope gets a 64-hex fingerprint; an empty one stays null", () => {
    const proj = freshProject();
    git(proj, "init", "-q", "--object-format=sha256");
    mkdirSync(join(proj, "src"), { recursive: true });
    mkdirSync(join(proj, "aidlc"), { recursive: true });
    writeFileSync(join(proj, "src", "a.ts"), "a\n");
    writeFileSync(join(proj, "aidlc", "state.md"), "state\n");
    expect(codekbScopeFingerprint(proj, ["src/"])).toMatch(/^[0-9a-f]{64}$/);
    expect(codekbScopeFingerprint(proj, ["./"], ["aidlc", "src"])).toBeNull();
  });

  test("a mint leaves no object in the repository's own store", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "a.ts"), "uncommitted\n");
    expect(codekbScopeFingerprint(proj, ["src/"])).not.toBeNull();
    expect(looseObjects(proj)).toEqual([]);
  });

  test.skipIf(!STORE_CAN_BE_READ_ONLY)("a store the mint cannot write to still gives the fingerprint, the same one a writable store gives", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "a.ts"), "fresh edit\n");
    // Read-only first: nothing of this edit is in the store yet.
    const readOnly = withReadOnlyStore(proj, () => codekbScopeFingerprint(proj, ["src/"]));
    expect(readOnly).not.toBeNull();
    expect(codekbScopeFingerprint(proj, ["src/"])).toBe(readOnly);
  });

  test("the repository's store is read whole through the alternate when its path holds the PATH delimiter", () => {
    const parent = freshProject();
    const proj = join(parent, `a${delimiter}b`);
    mkdirSync(proj);
    gitInit(proj);
    writeFileSync(join(proj, "a.ts"), "committed\n");
    git(proj, "add", "a.ts");
    git(proj, "-c", "user.name=t248", "-c", "user.email=t248@example.invalid", "commit", "-q", "-m", "a");
    const blob = git(proj, "rev-parse", "HEAD:a.ts").trim();
    const store = join(proj, ".git", "objects");
    const scratch = join(parent, "scratch-objects");
    mkdirSync(scratch);
    // With a scratch store in front, the blob is reachable only through the alternate.
    const found = (entry: string) =>
      spawnSync("git", ["-C", proj, "cat-file", "-e", blob], {
        env: { ...process.env, GIT_OBJECT_DIRECTORY: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: entry },
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
      }).status === 0;
    expect(gitAlternateEntry(store)).toBe(`"${store.replaceAll("\\", "\\\\")}"`);
    expect(found(gitAlternateEntry(store))).toBe(true);
    expect(found(store)).toBe(false);
    expect(codekbScopeFingerprint(proj, ["./"])).not.toBeNull();
  });
});

// ============================================================================
// 2b. codekbScopeChangedFiles — the per-file delta behind a STALE verdict.
// ============================================================================
describe("t248 codekbScopeChangedFiles — manifest delta", () => {
  // A snapshot, asserted present: the delta tests need both halves.
  const snap = (proj: string, paths: string[]): CodekbScopeSnapshot => {
    const s = codekbScopeSnapshot(proj, paths);
    expect(s).not.toBeNull();
    return s as CodekbScopeSnapshot;
  };
  const delta = (proj: string, stored: CodekbScopeSnapshot, current: CodekbScopeSnapshot) =>
    codekbScopeChangedFiles(proj, stored.fingerprint, stored.manifest, current);

  test("the snapshot's fingerprint is the mint's, and its manifest rebuilds that tree", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    const s = snap(proj, ["src/payments/"]);
    expect(s.fingerprint).toBe(codekbScopeFingerprint(proj, ["src/payments/"]) as string);
    expect(codekbScopeManifestTree(proj, s.manifest)).toBe(s.fingerprint);
    expect(looseObjects(proj)).toEqual([]); // rebuilding writes nothing to the repo's store
  });

  test("lists only the changed files inside the analyzed scope", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    writeFileSync(join(proj, "src", "payments", "util.ts"), "u\n");
    const stored = snap(proj, ["src/payments/"]);
    // one file changes, the other is untouched
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a changed\n");
    expect(delta(proj, stored, snap(proj, ["src/payments/"]))).toEqual(["src/payments/gw.ts"]);
  });

  test("a new file inside scope appears in the delta", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    const stored = snap(proj, ["src/payments/"]);
    writeFileSync(join(proj, "src", "payments", "new.ts"), "n\n");
    expect(delta(proj, stored, snap(proj, ["src/payments/"]))).toEqual(["src/payments/new.ts"]);
  });

  test("a mode change alone appears in the delta", () => {
    if (process.platform === "win32") return; // no executable bit to flip
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "run.sh"), "echo\n");
    const stored = snap(proj, ["src/"]);
    chmodSync(join(proj, "src", "run.sh"), 0o755);
    expect(delta(proj, stored, snap(proj, ["src/"]))).toEqual(["src/run.sh"]);
  });

  test("equal fingerprints → empty delta (never null)", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    const stored = snap(proj, ["src/payments/"]);
    expect(delta(proj, stored, stored)).toEqual([]);
  });

  test("changes OUTSIDE the analyzed scope are not in the delta", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    mkdirSync(join(proj, "src", "auth"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    writeFileSync(join(proj, "src", "auth", "login.ts"), "b\n");
    const stored = snap(proj, ["src/payments/"]);
    writeFileSync(join(proj, "src", "auth", "login.ts"), "b changed\n");
    // the payments-scoped tree is unchanged, so stored===current → []
    expect(delta(proj, stored, snap(proj, ["src/payments/"]))).toEqual([]);
  });

  test("a renamed in-scope file emits BOTH the old and new path", () => {
    // A rescan must revisit the deleted source and the new dest; rename-collapsed
    // output would list only the dest and leave stale knowledge for the old path.
    const proj = freshProject();
    gitInit(proj);
    spawnSync("git", ["-C", proj, "config", "diff.renames", "true"], { encoding: "utf-8" });
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "export const gateway = 1;\n".repeat(20));
    const stored = snap(proj, ["src/payments/"]);
    writeFileSync(join(proj, "src", "payments", "gw2.ts"), "export const gateway = 1;\n".repeat(20));
    rmSync(join(proj, "src", "payments", "gw.ts"));
    expect(delta(proj, stored, snap(proj, ["src/payments/"]))).toEqual([
      "src/payments/gw.ts",
      "src/payments/gw2.ts",
    ]);
  });

  // Windows keeps names as UTF-16 text, so no such name exists there.
  test.skipIf(process.platform === "win32")("a changed filename with invalid UTF-8 bytes → null (never a corrupted path)", () => {
    // git paths are bytes; a non-UTF-8 filename (legal on Unix) must fail to
    // null (rescan full), not be rewritten with U+FFFD and mislead a rescan.
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    const badPath = Buffer.concat([Buffer.from(`${proj}/src/bad-`), Buffer.from([0xff]), Buffer.from(".ts")]);
    try {
      writeFileSync(badPath, "a\n");
    } catch {
      return; // filesystem rejected the byte sequence; skip on such platforms
    }
    const stored = snap(proj, ["src/"]);
    writeFileSync(badPath, "a changed\n");
    const current = snap(proj, ["src/"]);
    if (stored.fingerprint === current.fingerprint) return; // fs normalized the name away
    expect(delta(proj, stored, current)).toBeNull();
  });

  test("a store with no recorded manifest (published by an older version) → null, never a delta", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "a.ts"), "a\n");
    const stored = snap(proj, ["src/"]);
    writeFileSync(join(proj, "src", "a.ts"), "a changed\n");
    expect(codekbScopeChangedFiles(proj, stored.fingerprint, null, snap(proj, ["src/"]))).toBeNull();
  });

  test("a manifest that does not rebuild the stored fingerprint → null, never a wrong delta", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "a.ts"), "a\n");
    writeFileSync(join(proj, "src", "b.ts"), "b\n");
    const older = snap(proj, ["src/"]);
    writeFileSync(join(proj, "src", "a.ts"), "a2\n");
    const stored = snap(proj, ["src/"]);
    writeFileSync(join(proj, "src", "b.ts"), "b2\n");
    const current = snap(proj, ["src/"]);
    // the manifest left from an earlier publish, beside a newer store fingerprint:
    // diffing it would wrongly list a.ts, so it must be refused.
    expect(codekbScopeChangedFiles(proj, stored.fingerprint, older.manifest, current)).toBeNull();
    // an edited manifest: one entry's hash rewritten
    const edited = Buffer.from(
      stored.manifest.toString("latin1").replace(/ [0-9a-f]{40,64} 0\tsrc\/a\.ts/, ` ${"1".repeat(40)} 0\tsrc/a.ts`),
      "latin1",
    );
    expect(edited.equals(stored.manifest)).toBe(false);
    expect(codekbScopeChangedFiles(proj, stored.fingerprint, edited, current)).toBeNull();
    // the true manifest gives the true delta
    expect(codekbScopeChangedFiles(proj, stored.fingerprint, stored.manifest, current)).toEqual(["src/b.ts"]);
  });

  test("a stored fingerprint that is a commit, not a tree → null, not a whole-repo delta", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    spawnSync("git", ["-C", proj, "add", "-A"], { encoding: "utf-8" });
    spawnSync("git", ["-C", proj, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init"], { encoding: "utf-8" });
    const commit = spawnSync("git", ["-C", proj, "rev-parse", "HEAD"], { encoding: "utf-8" }).stdout.trim();
    expect(commit).toMatch(/^[0-9a-f]{40,64}$/);
    const earlier = snap(proj, ["src/payments/"]);
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a changed\n");
    const current = snap(proj, ["src/payments/"]);
    expect(commit).not.toBe(current.fingerprint);
    // a real manifest beside it does not make the commit a tree it rebuilds
    expect(codekbScopeChangedFiles(proj, commit, earlier.manifest, current)).toBeNull();
  });

  test("null / malformed fingerprint or manifest on either side → null (fall back to full rescan)", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "a.ts"), "a\n");
    const good = snap(proj, ["src/"]);
    expect(codekbScopeChangedFiles(proj, null, good.manifest, good)).toBeNull();
    expect(codekbScopeChangedFiles(proj, good.fingerprint, good.manifest, null)).toBeNull();
    expect(codekbScopeChangedFiles(proj, "unknown", good.manifest, good)).toBeNull();
    expect(
      codekbScopeChangedFiles(proj, good.fingerprint, good.manifest, { fingerprint: "not-a-hash", manifest: good.manifest }),
    ).toBeNull();
    expect(codekbScopeChangedFiles(proj, "0".repeat(40), Buffer.from("garbage\0"), good)).toBeNull();
    expect(codekbScopeChangedFiles(proj, "0".repeat(40), Buffer.alloc(0), good)).toBeNull();
  });

  test("filenames are returned verbatim (no trimming of surrounding paths)", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "pay ments"), { recursive: true });
    writeFileSync(join(proj, "src", "pay ments", "gw.ts"), "a\n");
    const stored = snap(proj, ["src/"]);
    writeFileSync(join(proj, "src", "pay ments", "gw.ts"), "a changed\n");
    expect(delta(proj, stored, snap(proj, ["src/"]))).toEqual(["src/pay ments/gw.ts"]);
  });

  test("a current file list git could not print is no list: null, never every file as removed", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "a.ts"), "a\n");
    const stored = snap(proj, ["src/"]);
    writeFileSync(join(proj, "src", "a.ts"), "a changed\n");
    const current = { fingerprint: snap(proj, ["src/"]).fingerprint, manifest: Buffer.alloc(0) };
    expect(delta(proj, stored, current)).toBeNull();
  });
});

// ============================================================================
// 3. scopePathCovered — the compare mode's coverage test.
// ============================================================================
describe("t248 scopePathCovered", () => {
  test("literal match and dir-prefix subsumption; no glob semantics", () => {
    expect(scopePathCovered(["src/payments/"], "src/payments/")).toBe(true);
    expect(scopePathCovered(["src/"], "src/payments/")).toBe(true);
    expect(scopePathCovered(["src/payments/"], "src/")).toBe(false);
    expect(scopePathCovered(["src/auth/"], "src/payments/")).toBe(false);
    // a FILE entry (no trailing slash) covers only itself
    expect(scopePathCovered(["src/a.ts"], "src/a.ts")).toBe(true);
    expect(scopePathCovered(["src/a.ts"], "src/a.ts.bak")).toBe(false);
  });

  test("a trailing slash or a leading ./ does not change what a path names (#2578)", () => {
    // the same directory, spelled with and without the slash, either way round
    expect(scopePathCovered(["platform/control_plane", "applications"], "platform/control_plane/")).toBe(true);
    expect(scopePathCovered(["platform/control_plane/", "applications/"], "platform/control_plane")).toBe(true);
    expect(scopePathCovered(["src/"], "./src/")).toBe(true);
    expect(scopePathCovered(["./src/"], "src/x.ts")).toBe(true);
    // only a directory written with its slash covers what is under it; a prefix ends at a "/"
    expect(scopePathCovered(["src"], "src/x/")).toBe(false);
    expect(scopePathCovered(["src/"], "src2/")).toBe(false);
    expect(scopePathCovered(["a/"], "a.txt")).toBe(false);
    // a narrower path still does not cover a wider one, however it is spelled
    expect(scopePathCovered(["src/payments"], "src/")).toBe(false);
    expect(scopePathCovered(["src/"], "./")).toBe(false);
    // the repo root is the callers' case (kind: full, the literal ./ snapshot), not this test's
    expect(scopePathCovered(["./"], "src/payments/")).toBe(false);
    expect(scopePathCovered(["."], "./")).toBe(true);
  });
});

// ============================================================================
// 4. The `codekb-scope-diff` VERB — spawned CLI surface.
// ============================================================================
describe("t248 codekb-scope-diff verb — status mode", () => {
  test("no store timestamp → NO_STORE", () => {
    const proj = freshProject();
    const res = runVerb(proj, "--json");
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).verdict).toBe("NO_STORE");
  });

  test("legacy store without a scope block → UNKNOWN_SCOPE (absent)", () => {
    const proj = freshProject();
    seedStore(proj, "# Timestamp\n\n- Date: 2026-07-27\n");
    const res = runVerb(proj, "--json");
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.verdict).toBe("UNKNOWN_SCOPE");
    expect(parsed.reason).toBe("absent");
    const human = runVerb(proj);
    expect(human.stdout).toContain(
      "A focused merge may retain its prose, but prior paths and components are not claimed as verified coverage until rescanned.",
    );
  });

  test("matching fingerprint → CURRENT; edit inside scope → STALE", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    const fp = codekbScopeFingerprint(proj, ["src/payments/"]);
    expect(fp).not.toBeNull();
    seedStore(proj, timestampBody({ fingerprint: fp as string }));
    const current = runVerb(proj, "--json");
    expect(current.status).toBe(0);
    expect(JSON.parse(current.stdout).verdict).toBe("CURRENT");
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a changed\n");
    const stale = runVerb(proj, "--json");
    expect(stale.status).toBe(0);
    const parsed = JSON.parse(stale.stdout);
    expect(parsed.verdict).toBe("STALE");
    expect(parsed.store_intent).toBe("fix-payment-timeout");
  });

  test("STALE carries the per-file changed_files delta", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    writeFileSync(join(proj, "src", "payments", "util.ts"), "u\n");
    const snapshot = codekbScopeSnapshot(proj, ["src/payments/"]);
    seedStore(proj, timestampBody({ fingerprint: snapshot?.fingerprint as string }));
    seedManifest(proj, snapshot);
    // only gw.ts changes
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a changed\n");
    const res = runVerb(proj, "--json");
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.verdict).toBe("STALE");
    expect(parsed.changed_files).toEqual(["src/payments/gw.ts"]);
    expect(runVerb(proj).stdout).toBe(PLAIN_STALE);
  });

  test("only --json has git print the file list", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    seedStore(proj, timestampBody({ fingerprint: codekbScopeFingerprint(proj, ["src/payments/"]) as string }));
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a changed\n");
    // git's own log of the commands it ran.
    const lists = (...args: string[]): number => {
      const log = join(proj, `git-commands${args.join("")}.log`);
      process.env.GIT_TRACE = log;
      try {
        expect(runVerb(proj, ...args).stdout).toContain("STALE");
      } finally {
        delete process.env.GIT_TRACE;
      }
      const ran = readFileSync(log, "utf-8");
      expect(ran).toContain("git write-tree");
      return ran.split("git ls-files -s -z").length - 1;
    };
    expect(lists()).toBe(0);
    expect(lists("--json")).toBe(1);
  });

  test("3000 changed files: --json lists each, and the plain answer names none", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    const files = Array.from({ length: 3000 }, (_, i) => `src/payments/file-${String(i).padStart(4, "0")}.ts`);
    for (const file of files) writeFileSync(join(proj, file), "a\n");
    const snapshot = codekbScopeSnapshot(proj, ["src/payments/"]);
    seedStore(proj, timestampBody({ fingerprint: snapshot?.fingerprint as string }));
    seedManifest(proj, snapshot);
    for (const file of files) writeFileSync(join(proj, file), "b\n");
    expect(runVerb(proj).stdout).toBe(PLAIN_STALE);
    expect(JSON.parse(runVerb(proj, "--json").stdout).changed_files).toEqual(files);
  });

  // Windows allows no control byte in a file name.
  test.skipIf(process.platform === "win32")("a changed filename with a terminal control byte: exact in --json, never in the plain answer", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    // a filename carrying an ESC byte: printed raw it would inject a terminal
    // control sequence.
    const evil = "src/payments/g\u001b[31mw.ts";
    writeFileSync(join(proj, evil), "a\n");
    const snapshot = codekbScopeSnapshot(proj, ["src/payments/"]);
    seedStore(proj, timestampBody({ fingerprint: snapshot?.fingerprint as string }));
    seedManifest(proj, snapshot);
    writeFileSync(join(proj, evil), "a changed\n");
    const json = runVerb(proj, "--json").stdout;
    expect(json).not.toContain("\u001b");
    const parsed = JSON.parse(json);
    expect(parsed.verdict).toBe("STALE");
    expect(parsed.changed_files).toEqual([evil]); // JSON carries the exact path
    expect(runVerb(proj).stdout).toBe(PLAIN_STALE);
  });

  test("STALE with an absent stored tree surfaces changed_files: null (rescan-full signal)", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    // store a well-formed sha that is NOT the current tree and not in the DB,
    // so the verdict is STALE (fingerprint mismatch) but the delta is unknown.
    seedStore(proj, timestampBody({ fingerprint: "0".repeat(40) }));
    const res = runVerb(proj, "--json");
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.verdict).toBe("STALE");
    expect(parsed.changed_files).toBeNull();
    expect(runVerb(proj).stdout).toBe(PLAIN_STALE);
  });

  test("a store published before manifests were recorded → STALE with changed_files: null", () => {
    // The upgrade case: a real, once-current fingerprint and no manifest beside it.
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    const fp = codekbScopeFingerprint(proj, ["src/payments/"]);
    seedStore(proj, timestampBody({ fingerprint: fp as string }));
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a changed\n");
    const parsed = JSON.parse(runVerb(proj, "--json").stdout);
    expect(parsed.verdict).toBe("STALE");
    expect(parsed.changed_files).toBeNull();
    expect(runVerb(proj).stdout).toBe(PLAIN_STALE);
  });

  test("a manifest left from an earlier store → STALE with changed_files: null, never its delta", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    writeFileSync(join(proj, "src", "payments", "util.ts"), "u\n");
    seedManifest(proj, codekbScopeSnapshot(proj, ["src/payments/"]));
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a2\n");
    const fp = codekbScopeFingerprint(proj, ["src/payments/"]);
    seedStore(proj, timestampBody({ fingerprint: fp as string }));
    writeFileSync(join(proj, "src", "payments", "util.ts"), "u2\n");
    const parsed = JSON.parse(runVerb(proj, "--json").stdout);
    expect(parsed.verdict).toBe("STALE");
    expect(parsed.changed_files).toBeNull();
  });

  test.each(["", "apps/caf\u00e9 site"])("a publish records the manifest, and the next STALE lists exactly what moved (project folder in its repository: %p)", (folder) => {
    const repo = freshProject();
    gitInit(repo);
    const proj = join(repo, folder);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    writeFileSync(join(proj, "src", "payments", "util.ts"), "u\n");
    const paths = ["src/payments/"];
    const snap = spawnSync(BUN, [UTILITY, "codekb-snapshot", "--project-dir", proj, "--paths", paths.join(","), "--json"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: childEnv(),
    });
    expect(snap.status, snap.stderr).toBe(0);
    const baseline = JSON.parse(snap.stdout) as { store_generation: string; source_fingerprint: string };
    const staged = join(proj, "staged-codekb");
    mkdirSync(staged);
    for (const name of CODEKB_ARTIFACTS) {
      writeFileSync(
        join(staged, name),
        name === "reverse-engineering-timestamp.md"
          ? timestampBody({ fingerprint: codekbScopeFingerprint(proj, paths) as string })
          : `# ${name}\n`,
      );
    }
    const published = spawnSync(
      BUN,
      [
        UTILITY, "codekb-publish", "--project-dir", proj, "--staged", staged, "--paths", paths.join(","),
        "--expect-store", baseline.store_generation, "--expect-source", baseline.source_fingerprint, "--json",
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: childEnv() },
    );
    expect(published.status, published.stderr).toBe(0);
    expect(published.stderr).not.toContain("scope manifest");
    // Where the list is kept and what it holds, letter for letter.
    const kept = join(proj, "aidlc", "spaces", DEFAULT_SPACE, "intents", ".aidlc-codekb-scope-manifests", JSON.parse(published.stdout).repo);
    expect(readFileSync(kept, "utf-8")).toBe([
      "100644 78981922613b2afb6025042ff6bd878ac1994e85 0\tsrc/payments/gw.ts\0",
      "100644 4ae8ef021bf6fcfff43a13be5abfa52bb6fb5dbc 0\tsrc/payments/util.ts\0",
    ].join(""));
    expect(JSON.parse(runVerb(proj, "--json").stdout).verdict).toBe("CURRENT");
    writeFileSync(join(proj, "src", "payments", "util.ts"), "u changed\n");
    const parsed = JSON.parse(runVerb(proj, "--json").stdout);
    expect(parsed.verdict).toBe("STALE");
    expect(parsed.changed_files).toEqual(["src/payments/util.ts"]);
  });

  test("CURRENT does not carry a changed_files field", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    const fp = codekbScopeFingerprint(proj, ["src/payments/"]);
    seedStore(proj, timestampBody({ fingerprint: fp as string }));
    const parsed = JSON.parse(runVerb(proj, "--json").stdout);
    expect(parsed.verdict).toBe("CURRENT");
    expect(parsed.changed_files).toBeUndefined();
  });

  test("full-root fingerprint excludes its own codekb store", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "app.ts"), "a\n");

    const mint = runVerb(proj, "--mint", "--paths", "./");
    expect(mint.status).toBe(0);
    const fingerprint = mint.stdout.trim();
    expect(fingerprint).toMatch(/^[0-9a-f]{40,64}$/);
    seedStore(
      proj,
      timestampBody({
        kind: "full",
        fingerprint,
        analyzedPaths: ["./"],
      }),
    );

    const current = runVerb(proj, "--json");
    expect(current.status).toBe(0);
    expect(JSON.parse(current.stdout).verdict).toBe("CURRENT");

    writeFileSync(join(proj, "src", "app.ts"), "changed\n");
    expect(JSON.parse(runVerb(proj, "--json").stdout).verdict).toBe("STALE");
  });

  test("full-root exclusion is relative to a nested project, not the parent git root", () => {
    const parent = freshProject();
    gitInit(parent);
    const proj = join(parent, "package");
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "app.ts"), "a\n");
    const outside = join(parent, "outside.ts");
    writeFileSync(outside, "outside one\n");

    const mint = runVerb(proj, "--mint", "--paths", "./");
    expect(mint.status).toBe(0);
    const fingerprint = mint.stdout.trim();
    seedStore(
      proj,
      timestampBody({
        kind: "full",
        fingerprint,
        analyzedPaths: ["./"],
      }),
    );

    writeFileSync(outside, "outside two\n");
    expect(JSON.parse(runVerb(proj, "--json").stdout).verdict).toBe("CURRENT");
  });

  test("scope block without a computable fingerprint (non-git) → UNVERIFIED", () => {
    const proj = freshProject(); // no git init
    seedStore(proj, timestampBody({ fingerprint: "abc123" }));
    const res = runVerb(proj, "--json");
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).verdict).toBe("UNVERIFIED");
  });

  test("store with fingerprint: unknown → UNVERIFIED even in a git tree", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    seedStore(proj, timestampBody({ fingerprint: "unknown" }));
    const res = runVerb(proj, "--json");
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).verdict).toBe("UNVERIFIED");
  });

  test("stored failed pathspec → UNVERIFIED, never false CURRENT on the empty tree", () => {
    const proj = freshProject();
    gitInit(proj);
    seedStore(
      proj,
      timestampBody({
        analyzedPaths: ["missing/"],
        fingerprint: "4b825dc642cb6eb9a060e54bf8d69288fbee4904",
      }),
    );
    const parsed = JSON.parse(runVerb(proj, "--json").stdout);
    expect(parsed.verdict).toBe("UNVERIFIED");
    expect(parsed.detail).toBe("fingerprint not computable here");
  });
});

describe("t248 codekb-scope-diff verb — compare mode", () => {
  test("project-relative compare from a nested cwd reads and removes only the active record draft", () => {
    const proj = freshProject();
    seedStore(proj, timestampBody({ fingerprint: "abc" }));
    writeFileSync(seededStateFile(proj), "# AI-DLC State\n\n**Current Stage**: reverse-engineering\n");
    const draft = join(seededRecordDir(proj), "inception", "reverse-engineering", `scope-draft-${basename(proj)}.md`);
    const cwd = join(proj, "target");
    const path = relative(proj, draft);
    const decoy = join(cwd, path);
    mkdirSync(dirname(draft), { recursive: true });
    mkdirSync(dirname(decoy), { recursive: true });
    writeFileSync(draft, timestampBody({ fingerprint: "abc" }));
    writeFileSync(decoy, "not a scope");
    const res = runVerbFrom(cwd, proj, "--compare", path, "--json");
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ verdict: "COVERS", draft_removed: true });
    expect(existsSync(draft)).toBe(false);
    expect(readFileSync(decoy, "utf-8")).toBe("not a scope");
  });

  test("a compared scope draft in the active record is removed; any other file is only read", () => {
    const proj = freshProject();
    seedStore(proj, timestampBody({ fingerprint: "abc" }));
    // A live record, as during Reverse Engineering: its state file selects it.
    writeFileSync(seededStateFile(proj), "# AI-DLC State\n\n**Current Stage**: reverse-engineering\n");
    const reDir = join(seededRecordDir(proj), "inception", "reverse-engineering");
    mkdirSync(reDir, { recursive: true });
    const draft = join(reDir, `scope-draft-${basename(proj)}.md`);
    writeFileSync(draft, timestampBody({ fingerprint: "abc" }));
    const res = runVerb(proj, "--compare", draft, "--json");
    expect(res.status, res.stderr).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.verdict).toBe("COVERS");
    expect(parsed.draft_removed).toBe(true);
    expect(existsSync(draft)).toBe(false);
    // A file anywhere else, even one named like a draft, stays.
    const elsewhere = join(proj, `scope-draft-${basename(proj)}.md`);
    writeFileSync(elsewhere, timestampBody({ fingerprint: "abc" }));
    const kept = runVerb(proj, "--compare", elsewhere);
    expect(kept.stdout).toContain("COVERS");
    expect(kept.stdout).not.toContain("removed");
    expect(existsSync(elsewhere)).toBe(true);
  });

  test("a compare removes only the compared repo's draft, whatever the store says", () => {
    const proj = freshProject();
    writeFileSync(seededStateFile(proj), "# AI-DLC State\n\n**Current Stage**: reverse-engineering\n");
    const reDir = join(seededRecordDir(proj), "inception", "reverse-engineering");
    mkdirSync(reDir, { recursive: true });
    const draftFor = (repo: string) => {
      const path = join(reDir, `scope-draft-${repo}.md`);
      writeFileSync(path, timestampBody({ fingerprint: "abc" }));
      return path;
    };
    // Another repo's draft compared under this repo's name is only read.
    const other = draftFor("another-repo");
    seedStore(proj, timestampBody({ fingerprint: "abc" }));
    expect(runVerb(proj, "--compare", other).stdout).not.toContain("removed");
    expect(existsSync(other)).toBe(true);
    // A store that predates scope tracking, or none at all, still consumes it.
    seedStore(proj, "# Reverse Engineering Timestamp\n\nno scope block\n");
    const legacy = draftFor(basename(proj));
    const unknown = JSON.parse(runVerb(proj, "--compare", legacy, "--json").stdout);
    expect(unknown.verdict).toBe("UNKNOWN_SCOPE");
    expect(unknown.draft_removed).toBe(true);
    expect(existsSync(legacy)).toBe(false);
    rmSync(join(proj, "aidlc", "spaces", DEFAULT_SPACE, "codekb"), { recursive: true, force: true });
    const first = draftFor(basename(proj));
    const none = runVerb(proj, "--compare", first);
    expect(none.stdout).toContain("NO_STORE");
    expect(none.stdout).toContain("The scope draft has been removed.");
    expect(existsSync(first)).toBe(false);
  });

  test("disjoint incoming scope → NARROWER with the exact discard list", () => {
    const proj = freshProject();
    seedStore(proj, timestampBody({ fingerprint: "abc" }));
    const incoming = join(proj, "incoming-ts.md");
    writeFileSync(
      incoming,
      timestampBody({
        intent: "restructure-auth",
        analyzedPaths: ["src/auth/"],
        components: ["auth-service"],
      }),
    );
    const res = runVerb(proj, "--compare", incoming, "--json");
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.verdict).toBe("NARROWER");
    expect(parsed.discarded_paths).toEqual(["src/payments/"]);
    expect(parsed.discarded_components).toEqual(["payment-gateway"]);
    expect(parsed.store_intent).toBe("fix-payment-timeout");
    expect(parsed.incoming_intent).toBe("restructure-auth");
    const human = runVerb(proj, "--compare", incoming);
    expect(human.stdout).toContain(
      "NARROWER: the incoming scope no longer claims verified deep coverage for:",
    );
  });

  test("valid incoming full root covers a partial store", () => {
    const proj = freshProject();
    seedStore(proj, timestampBody({ fingerprint: "abc" }));
    const incoming = join(proj, "incoming-full.md");
    writeFileSync(
      incoming,
      timestampBody({ kind: "full", intent: "rebuild", analyzedPaths: ["./"], components: [] }),
    );
    const res = runVerb(proj, "--compare", incoming, "--json");
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.verdict).toBe("COVERS");
    expect(parsed.discarded_paths).toEqual([]);
  });

  test("a partial incoming scan cannot replace a full store", () => {
    const proj = freshProject();
    seedStore(
      proj,
      timestampBody({
        kind: "full",
        fingerprint: "abc",
        analyzedPaths: ["./"],
        components: [],
      }),
    );
    const incoming = join(proj, "incoming-partial.md");
    writeFileSync(
      incoming,
      timestampBody({ analyzedPaths: ["src/"], components: [] }),
    );
    const parsed = JSON.parse(runVerb(proj, "--compare", incoming, "--json").stdout);
    expect(parsed.verdict).toBe("NARROWER");
    expect(parsed.discarded_paths).toEqual(["./"]);
  });

  test("incoming kind: full without ./ → UNKNOWN_SCOPE", () => {
    const proj = freshProject();
    seedStore(proj, timestampBody({ fingerprint: "abc" }));
    const incoming = join(proj, "incoming-invalid-full.md");
    writeFileSync(
      incoming,
      timestampBody({ kind: "full", analyzedPaths: ["src/"], components: [] }),
    );
    const parsed = JSON.parse(runVerb(proj, "--compare", incoming, "--json").stdout);
    expect(parsed.verdict).toBe("UNKNOWN_SCOPE");
    expect(parsed.detail).toContain("analyzed.paths must include ./");
  });

  test("incoming kind: partial with ./ → UNKNOWN_SCOPE, never universal coverage", () => {
    const proj = freshProject();
    seedStore(proj, timestampBody({ fingerprint: "abc", components: [] }));
    const incoming = join(proj, "incoming-invalid-partial.md");
    writeFileSync(
      incoming,
      timestampBody({ kind: "partial", analyzedPaths: ["./"], components: [] }),
    );
    const parsed = JSON.parse(runVerb(proj, "--compare", incoming, "--json").stdout);
    expect(parsed.verdict).toBe("UNKNOWN_SCOPE");
    expect(parsed.detail).toContain("requires kind: full");
  });

  test("incoming dir-prefix superset → COVERS (src/ covers src/payments/)", () => {
    const proj = freshProject();
    seedStore(
      proj,
      timestampBody({ fingerprint: "abc", components: [] }),
    );
    const incoming = join(proj, "incoming-super.md");
    writeFileSync(
      incoming,
      timestampBody({ intent: "wide", analyzedPaths: ["src/"], components: [] }),
    );
    const res = runVerb(proj, "--compare", incoming, "--json");
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout).verdict).toBe("COVERS");
  });

  test("missing --compare file → hard error (a lifecycle mistake, not a verdict)", () => {
    const proj = freshProject();
    seedStore(proj, timestampBody({ fingerprint: "abc" }));
    const res = runVerb(proj, "--compare", join(proj, "does-not-exist.md"));
    expect(res.status).not.toBe(0);
  });
});

describe("t248 codekb-scope-diff verb — mint mode", () => {
  test("lone-repo narrow scopes mint distinct non-empty-tree fingerprints", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    mkdirSync(join(proj, "src", "auth"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "payments\n");
    writeFileSync(join(proj, "src", "auth", "login.ts"), "auth\n");

    const payments = runVerb(proj, "--mint", "--paths", "src/payments/");
    const auth = runVerb(proj, "--mint", "--paths", "src/auth/");
    expect(payments.status).toBe(0);
    expect(auth.status).toBe(0);
    expect(payments.stdout.trim()).not.toBe(SHA1_EMPTY_TREE);
    expect(auth.stdout.trim()).not.toBe(SHA1_EMPTY_TREE);
    expect(payments.stdout.trim()).not.toBe(auth.stdout.trim());
  });

  test("--mint prints the same fingerprint the lib computes; --json carries paths", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src", "payments"), { recursive: true });
    writeFileSync(join(proj, "src", "payments", "gw.ts"), "a\n");
    const fp = codekbScopeFingerprint(proj, ["src/payments/"]);
    expect(fp).not.toBeNull();
    const res = runVerb(proj, "--mint", "--paths", "src/payments/");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe(fp as string);
    const asJson = runVerb(proj, "--mint", "--paths", "src/payments/", "--json");
    const parsed = JSON.parse(asJson.stdout);
    expect(parsed.fingerprint).toBe(fp);
    expect(parsed.paths).toEqual(["src/payments/"]);
  });

  test.skipIf(process.platform !== "win32")("on Windows, --mint gives back its paths with forward slashes", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "a.ts"), "a\n");
    const typed = JSON.parse(runVerb(proj, "--mint", "--paths", ".\\", "--json").stdout);
    const slash = JSON.parse(runVerb(proj, "--mint", "--paths", "./", "--json").stdout);
    expect(typed.paths).toEqual(["./"]);
    expect(typed.fingerprint).toBe(slash.fingerprint);
  });

  test("--mint outside a git tree prints unknown (recorded verbatim in the block)", () => {
    const proj = freshProject();
    const res = runVerb(proj, "--mint", "--paths", "src/");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("unknown");
  });

  test("--mint with a failed pathspec prints unknown, never the empty-tree hash", () => {
    const proj = freshProject();
    gitInit(proj);
    const res = runVerb(proj, "--mint", "--paths", "missing/");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("unknown");
  });

  test("--mint without --paths → hard error", () => {
    const proj = freshProject();
    const res = runVerb(proj, "--mint");
    expect(res.status).not.toBe(0);
  });
});

describe("t248 codekb-scope-diff verb: check mode", () => {
  test("a first scan checks its staged block: VALID with a current fingerprint, then stale after an edit", () => {
    const proj = freshProject();
    gitInit(proj);
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "app.ts"), "a\n");
    const fingerprint = runVerb(proj, "--mint", "--paths", "./").stdout.trim();
    // Staged where the stage writes it, inside the record, which the
    // fingerprint leaves out.
    const stagedDir = join(proj, "aidlc", "spaces", DEFAULT_SPACE, "intents", "260101-fix", ".aidlc-engine", "codekb-stage-app");
    mkdirSync(stagedDir, { recursive: true });
    const staged = join(stagedDir, "reverse-engineering-timestamp.md");
    writeFileSync(staged, timestampBody({ kind: "full", fingerprint, analyzedPaths: ["./"], components: ["app"] }));

    const human = runVerb(proj, "--check", staged);
    expect(human.status).toBe(0);
    expect(human.stdout).toContain("VALID: kind full, 1 analyzed path(s), 1 component(s), 1 shallow path(s).");
    expect(human.stdout).toContain("The fingerprint matches the source now.");
    const parsed = JSON.parse(runVerb(proj, "--check", staged, "--json").stdout);
    expect(parsed.verdict).toBe("VALID");
    expect(parsed.fingerprint).toBe("current");
    expect(parsed.analyzed_paths).toEqual(["./"]);
    expect(parsed.shallow_paths).toEqual(["src/"]);

    writeFileSync(join(proj, "src", "app.ts"), "changed\n");
    expect(JSON.parse(runVerb(proj, "--check", staged, "--json").stdout).fingerprint).toBe("stale");
    expect(runVerb(proj, "--check", staged).stdout).toContain("mint it again over analyzed.paths");

    // The template's empty list form parses as an empty list.
    writeFileSync(staged, timestampBody({ kind: "full", fingerprint, analyzedPaths: ["./"] }).replace("    - src/\n", "").replace("shallow:\n  paths:", "shallow:\n  paths: []"));
    const empty = JSON.parse(runVerb(proj, "--check", staged, "--json").stdout);
    expect(empty.verdict).toBe("VALID");
    expect(empty.shallow_paths).toEqual([]);
  });

  test("a block that would not publish is INVALID with the parser's reason", () => {
    const proj = freshProject();
    gitInit(proj);
    const staged = join(proj, "staged-timestamp.md");
    writeFileSync(staged, timestampBody({ kind: "full", fingerprint: "abc", analyzedPaths: ["src/"] }));
    const res = runVerb(proj, "--check", staged, "--json");
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.verdict).toBe("INVALID");
    expect(parsed.reason).toBe("malformed");
    expect(runVerb(proj, "--check", staged).stdout).toContain("INVALID (malformed): kind: full requires repository-root coverage");
  });

  test("project-relative check from a nested cwd ignores a same-named local file", () => {
    const proj = freshProject();
    const cwd = join(proj, "target");
    mkdirSync(cwd);
    writeFileSync(join(proj, "timestamp.md"), timestampBody({ fingerprint: "unknown" }));
    writeFileSync(join(cwd, "timestamp.md"), "not a scope");
    const res = runVerbFrom(cwd, proj, "--check", "timestamp.md", "--json");
    expect(res.status, res.stderr).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({ verdict: "VALID", fingerprint: "unknown" });
    writeFileSync(join(cwd, "only-local.md"), timestampBody({}));
    for (const flag of ["--check", "--compare"]) {
      const missing = runVerbFrom(cwd, proj, flag, "only-local.md");
      expect(missing.status).not.toBe(0);
      expect(JSON.parse(missing.stderr).error).toContain(join(proj, "only-local.md"));
      const omitted = runVerbFrom(cwd, proj, flag);
      expect(omitted.status).not.toBe(0);
      expect(JSON.parse(omitted.stderr).error).toBe(
        `codekb-scope-diff ${flag}: no file was given. Put the path of the file to ${flag.slice(2)} right after ${flag}.`,
      );
    }
  });

  test("a folder given to --check or --compare is refused by name, and nothing is read or removed", () => {
    const proj = freshProject();
    writeFileSync(seededStateFile(proj), "# AI-DLC State\n\n**Current Stage**: reverse-engineering\n");
    const repo = basename(proj);
    const stageDir = join(seededRecordDir(proj), ".aidlc-engine", `codekb-stage-${repo}`);
    mkdirSync(stageDir, { recursive: true });
    writeFileSync(join(stageDir, "reverse-engineering-timestamp.md"), timestampBody({ fingerprint: "unknown" }));
    const draftDir = join(seededRecordDir(proj), "inception", "reverse-engineering");
    const draft = join(draftDir, `scope-draft-${repo}.md`);
    mkdirSync(draftDir, { recursive: true });
    writeFileSync(draft, timestampBody({ fingerprint: "unknown" }));
    // The staging folder as `codekb --json` prints it, and the draft's folder as a full path.
    const given: Array<[string, string, string]> = [
      ["--check", `${relative(proj, stageDir).replaceAll("\\", "/")}/`, "check"],
      ["--compare", draftDir, "compare"],
    ];
    for (const [flag, value, verb] of given) {
      const said = JSON.stringify({
        error: `codekb-scope-diff ${flag}: ${resolve(proj, value)} is a folder, not a file. Give the path of the file to ${verb}.`,
      });
      for (const json of [[], ["--json"]]) {
        const res = runVerb(proj, flag, value, ...json);
        expect(res.status, res.stderr).not.toBe(0);
        expect(res.stdout).toBe("");
        expect(res.stderr.trim()).toBe(said);
      }
    }
    expect(readFileSync(draft, "utf-8")).toBe(timestampBody({ fingerprint: "unknown" }));
  });

  test("a file that is not there names the project folder a path without a root starts at, and a full path as it is", () => {
    const proj = freshProject();
    writeFileSync(seededStateFile(proj), "# AI-DLC State\n\n**Current Stage**: reverse-engineering\n");
    const cwd = join(proj, "target");
    mkdirSync(cwd);
    for (const flag of ["--check", "--compare"]) {
      const fromProject = runVerbFrom(cwd, proj, flag, "missing.md");
      expect(fromProject.status, fromProject.stderr).not.toBe(0);
      expect(fromProject.stderr.trim()).toBe(JSON.stringify({
        error: `codekb-scope-diff ${flag}: file not found: ${join(proj, "missing.md")}. ` +
          "The path you gave was looked up starting from the project folder, so write it from that folder " +
          `or give the full path. The project folder is ${resolve(proj)}`,
      }));
      const full = runVerbFrom(cwd, proj, flag, join(proj, "missing.md"));
      expect(full.status, full.stderr).not.toBe(0);
      expect(full.stderr.trim()).toBe(JSON.stringify({ error: `codekb-scope-diff ${flag}: file not found: ${join(proj, "missing.md")}` }));
    }
    // The record the team commits keeps the project folder out of the refusal it holds.
    const audit = readFileSync(seededAuditShard(proj), "utf-8");
    expect(audit).toContain("The project folder is <project-dir>");
    expect(audit).not.toContain(resolve(proj));
    expect(audit).not.toContain(proj);
  });

  test("outside git the fingerprint is unknown; a missing file is a usage error", () => {
    const proj = freshProject();
    const staged = join(proj, "staged-timestamp.md");
    writeFileSync(staged, timestampBody({ fingerprint: "unknown" }));
    expect(JSON.parse(runVerb(proj, "--check", staged, "--json").stdout).fingerprint).toBe("unknown");
    expect(runVerb(proj, "--check", join(proj, "missing.md")).status).not.toBe(0);
    expect(runVerb(proj, "--check").status).not.toBe(0);
  });
});

// ============================================================================
// AI-DLC's own files. The scan never reads them, so changing them (an update,
// a setting, a setup file it writes into) never makes the store out of date,
// while the project's own files beside them still do.
// ============================================================================
describe("t248 codekb freshness: AI-DLC's own files", () => {
  function installedProject(): string {
    const proj = freshProject();
    gitInit(proj);
    cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(proj, ".claude"), { recursive: true });
    mkdirSync(join(proj, "src"), { recursive: true });
    writeFileSync(join(proj, "src", "app.ts"), "a\n");
    mkdirSync(join(proj, ".github", "workflows"), { recursive: true });
    writeFileSync(join(proj, ".github", "workflows", "ci.yml"), "on: push\n");
    writeFileSync(join(proj, "AGENTS.md"), "# Team notes\n");
    return proj;
  }
  const write = (proj: string, path: string, body: string): void => {
    mkdirSync(dirname(join(proj, path)), { recursive: true });
    writeFileSync(join(proj, path), body);
  };

  test("an AI-DLC update, setting or setup file leaves a full-root store current; the project's own files do not", () => {
    const proj = installedProject();
    const mint = runVerb(proj, "--mint", "--paths", "./");
    expect(mint.status).toBe(0);
    const fingerprint = mint.stdout.trim();
    expect(fingerprint).toMatch(/^[0-9a-f]{40,64}$/);
    seedStore(proj, timestampBody({ kind: "full", fingerprint, analyzedPaths: ["./"] }));
    const verdict = (): string => JSON.parse(runVerb(proj, "--json").stdout).verdict;
    expect(verdict()).toBe("CURRENT");

    appendFileSync(join(proj, ".claude", "tools", "aidlc-version.ts"), "// update\n");
    write(proj, ".mcp.json", '{"mcpServers":{}}\n');
    write(proj, ".gitignore", "node_modules/\n");
    write(proj, "aidlc.settings.json", "{}\n");
    write(proj, ".kiro/settings/cli.json", "{}\n");
    write(proj, ".github/agents/aidlc-developer-agent.md", "agent\n");
    write(proj, ".github/hooks/aidlc.json", "{}\n");
    write(proj, ".github/skills/aidlc-bugfix/SKILL.md", "skill\n");
    write(proj, ".github/skills/review-pro/SKILL.md", "---\nname: review-pro\ngenerated-by: aidlc-runner-gen\n---\nrunner\n");
    write(proj, ".agents/skills/aidlc/SKILL.md", "skill\n");
    expect(verdict()).toBe("CURRENT");
    expect(codekbStoreIsCurrent(proj)).toBe(true);

    // AGENTS.md is the project's own here: no installed harness writes into it.
    for (const [path, edited, original] of [
      [".github/workflows/ci.yml", "on: pull_request\n", "on: push\n"],
      ["AGENTS.md", "# Team notes, changed\n", "# Team notes\n"],
      ["src/app.ts", "changed\n", "a\n"],
    ]) {
      write(proj, path, edited);
      expect(verdict(), path).toBe("STALE");
      write(proj, path, original);
      expect(verdict(), path).toBe("CURRENT");
    }
    write(proj, ".github/skills/team-release/SKILL.md", "---\nname: team-release\n---\nours\n");
    expect(verdict()).toBe("STALE");
    rmSync(join(proj, ".github", "skills", "team-release"), { recursive: true });
    expect(verdict()).toBe("CURRENT");
  });

  test("a left-out path the project also ignores still gives a fingerprint", () => {
    const proj = installedProject();
    write(proj, ".gitignore", ".claude/\naidlc.settings.local.json\n.vscode/*\n");
    write(proj, "aidlc.settings.local.json", "{}\n");
    write(proj, ".vscode/settings.json", "{}\n");
    const fingerprint = runVerb(proj, "--mint", "--paths", "./").stdout.trim();
    expect(fingerprint).toMatch(/^[0-9a-f]{40,64}$/);
    seedStore(proj, timestampBody({ kind: "full", fingerprint, analyzedPaths: ["./"] }));
    expect(JSON.parse(runVerb(proj, "--json").stdout).verdict).toBe("CURRENT");
    write(proj, "src/app.ts", "changed\n");
    expect(JSON.parse(runVerb(proj, "--json").stdout).verdict).toBe("STALE");
  });

  test("the pre-scan snapshot keeps its source fingerprint across an AI-DLC update", () => {
    const proj = installedProject();
    const snapshot = (): string => {
      const res = spawnSync(
        BUN,
        [UTILITY, "codekb-snapshot", "--paths", "./", "--json", "--project-dir", proj],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: childEnv() },
      );
      expect(res.status, res.stderr).toBe(0);
      return JSON.parse(res.stdout).source_fingerprint;
    };
    const before = snapshot();
    appendFileSync(join(proj, ".claude", "tools", "aidlc-version.ts"), "// update\n");
    write(proj, ".mcp.json", '{"mcpServers":{}}\n');
    expect(snapshot()).toBe(before);
    write(proj, "src/app.ts", "changed\n");
    expect(snapshot()).not.toBe(before);
  });

  test("the left-out paths come from the installed harness; a sibling repo leaves nothing out", () => {
    const proj = installedProject();
    expect(aidlcRootIntegrations(proj).map((integration) => integration.path).sort()).toEqual([".gitattributes", ".gitignore", ".mcp.json"]);
    const excluded = codekbFingerprintExcludes(proj, proj);
    for (const path of ["aidlc", ".claude", ".kiro", ".opencode", ".gitattributes", ".gitignore", ".mcp.json", "aidlc.settings.json"]) {
      expect(excluded).toContain(path);
    }
    expect(excluded).not.toContain("AGENTS.md");
    expect(excluded).not.toContain(".github");
    expect(codekbFingerprintExcludes(proj, join(proj, "payments"))).toEqual([]);
  });

  test("the stage's completion summary leaves the freshness check out", () => {
    const stage = readFileSync(join(REPO_ROOT, "core", "aidlc-common", "stages", "inception", "reverse-engineering.md"), "utf-8")
      .replace(/\s+/g, " ");
    const step5 = stage.slice(stage.indexOf("### Step 5:"), stage.indexOf("## Sensors"));
    expect(step5).toContain("Leave the knowledge base's freshness check out of the summary");
  });
});
