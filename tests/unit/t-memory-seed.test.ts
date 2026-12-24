// covers: function:frameworkMemorySeedDir, function:recompileForRuleFiles, function:ruleFilesNotHanded
//
// t-memory-seed — the ENGINE-ONLY-INSTALL self-heal (deterministic, no-LLM,
// no-network). Pins the additive fallback that recovers a user who copies ONLY
// the harness engine dir (e.g. dist/kiro/.kiro/) but NOT the sibling aidlc/
// workspace shell. Normally the shell (aidlc/spaces/default/memory/) ships as a
// SIBLING of the engine dir, so a complete dist/ copy already carries the method
// tree. When it is absent, the first /aidlc — which routes through the engine's
// intent-create → ensureWorkspaceDirs — seeds aidlc/spaces/default/memory/ from a
// copy the packager bundled INSIDE the engine at tools/data/memory-seed/
// (resolved by frameworkMemorySeedDir, mirroring frameworkTemplatesDir/DATA_DIR).
//
// Five contracts land here:
//   (a) THE BUNDLE: the packager emitted the method seed INSIDE the shipped
//       engine dir, and frameworkMemorySeedDir() resolves to it (in-process, the
//       `none` floor — a pure relative-to-DATA_DIR path).
//   (b) THE SELF-HEAL: a temp project with NO aidlc/ shell (engine-only install)
//       gains a populated aidlc/spaces/default/memory/ after the first creation.
//   (c) IDEMPOTENCY: a project whose default memory tree ALREADY exists (a normal
//       install that copied aidlc/) is left byte-unchanged — the existsSync guard
//       skips the seed, so a committed tree never churns.
//   (d) THE COPY RUNTIME: its memory folder ships without team.md and
//       project.md, so creation adds each one that is missing and keeps one
//       that exists.
//   (e) THE ROOT FILES: starting work in a copy config never ran in adds
//       AI-DLC's part of .gitignore after the team's own lines.
//   (f) THE GRAPH: a copy whose stage graph names neither team.md nor
//       project.md (as an earlier release's copy setup wrote it) names them for
//       every stage once its first piece of work puts them in; a flat project
//       from before the workspace layout gets both when its work moves in; a
//       project that already holds both is not compiled again there.
//
// MECHANISM. (a) imports frameworkMemorySeedDir in-process from the shipped dist
// tree (the `none` floor for an exported lib fn). (b)/(c) SPAWN the real engine
// CLI (`aidlc.ts engine intent create`) so the actual first-run path - creation →
// ensureWorkspaceDirs → the guarded cpSync — is exercised end-to-end, with the
// seed resolved relative to the SPAWNED tool's own location (DATA_DIR). Zero
// tokens, zero network.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { copyChannelOmits, projectionFiles, walkFiles } from "../../core/tools/aidlc-distribution.ts";
import { frameworkMemorySeedDir } from "../../dist/claude/.claude/tools/aidlc-graph.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const UTILITY = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc-utility.ts");
const BUNDLED_SEED = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "tools",
  "data",
  "memory-seed",
);
// Where ensureWorkspaceDirs lands the default-space method tree.
const DEFAULT_MEMORY_REL = join("aidlc", "spaces", "default", "memory");

const tempDirs: string[] = [];
afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function mkTemp(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `aidlc-tseed-${tag}-`));
  tempDirs.push(d);
  return d;
}

/** Create the first intent into a project via the real engine CLI - the first-run
 *  path that flows through ensureWorkspaceDirs (where the self-heal seed fires).
 *  frameworkMemorySeedDir resolves relative to the SPAWNED tool's location, so the
 *  bundled seed under dist/claude/.claude/tools/data/memory-seed/ is the source. */
function runIntentCreate(projectDir: string): ReturnType<typeof spawnSync> {
  return spawnSync(
    BUN,
    [UTILITY, "intent-create", "--scope", "poc", "--arguments", "x", "--project-dir", projectDir],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8" },
  );
}

describe("t-memory-seed engine-only-install self-heal", () => {
  // === (a) THE BUNDLE ======================================================
  test("a: frameworkMemorySeedDir resolves to the engine-bundled seed, which ships in dist", () => {
    const seed = frameworkMemorySeedDir();
    // Defaults to DATA_DIR/memory-seed relative to THIS test's import of the
    // shipped Claude tool — i.e. the bundled seed under that tree.
    expect(seed).toBe(BUNDLED_SEED);
    expect(existsSync(join(BUNDLED_SEED, "org.md"))).toBe(true);
    expect(readFileSync(join(BUNDLED_SEED, "org.md"), "utf-8").length).toBeGreaterThan(0);
    expect(existsSync(join(BUNDLED_SEED, "phases", "construction.md"))).toBe(true);
  });

  // === (b) THE SELF-HEAL ===================================================
  test("b: an engine-only install (NO aidlc/ shell) gains a populated default memory tree on first creation", () => {
    // A bare temp project — the engine-only-install shape: no sibling aidlc/ shell,
    // so the default-space method tree is ABSENT before the first /aidlc.
    const proj = mkTemp("heal");
    const defaultMemory = join(proj, DEFAULT_MEMORY_REL);
    expect(existsSync(defaultMemory), "default memory absent before creation").toBe(false);

    const res = runIntentCreate(proj);
    expect(res.status, `intent-create failed: ${res.stdout}\n${res.stderr}`).toBe(0);

    const orgMd = join(defaultMemory, "org.md");
    expect(existsSync(orgMd), "org.md seeded into default memory").toBe(true);
    const body = readFileSync(orgMd, "utf-8");
    expect(body.length, "seeded org.md has real content").toBeGreaterThan(0);
    // Byte-for-byte the engine bundle (it is a recursive copy, no transform).
    expect(body).toBe(readFileSync(join(BUNDLED_SEED, "org.md"), "utf-8"));
    expect(existsSync(join(defaultMemory, "phases", "construction.md"))).toBe(true);
  });

  // === (c) IDEMPOTENCY =====================================================
  test("c: an existing default memory tree is left byte-unchanged (guard skips the seed)", () => {
    // A normal install that copied aidlc/: the default memory tree already exists.
    // Plant a sentinel so we can prove the seed did NOT overwrite it.
    const proj = mkTemp("idemp");
    const defaultMemory = join(proj, DEFAULT_MEMORY_REL);
    mkdirSync(defaultMemory, { recursive: true });
    const sentinel = "SENTINEL-DO-NOT-OVERWRITE\n";
    const orgMd = join(defaultMemory, "org.md");
    writeFileSync(orgMd, sentinel, "utf-8");

    const res = runIntentCreate(proj);
    expect(res.status, `intent-create failed: ${res.stdout}\n${res.stderr}`).toBe(0);

    // The existsSync guard skipped the seed — the sentinel survives byte-for-byte,
    // so a committed/hand-edited default tree never churns.
    expect(readFileSync(orgMd, "utf-8")).toBe(sentinel);
  });

  // === (d) A COPY-CHANNEL RUNTIME ===========================================
  // The copy runtime ships the memory folder without the team's own files, so a
  // copy never replaces them. A fresh copy gets each one at its first creation,
  // and one the team already has is never replaced.
  test("d: a missing team.md or project.md is created from the seed; an existing one is kept", () => {
    const fresh = mkTemp("copy-fresh");
    const freshMemory = join(fresh, DEFAULT_MEMORY_REL);
    mkdirSync(freshMemory, { recursive: true });
    writeFileSync(join(freshMemory, "org.md"), readFileSync(join(BUNDLED_SEED, "org.md")));
    const created = runIntentCreate(fresh);
    expect(created.status, `intent-create failed: ${created.stdout}\n${created.stderr}`).toBe(0);
    for (const name of ["team.md", "project.md"]) {
      expect(readFileSync(join(freshMemory, name), "utf-8"), name)
        .toBe(readFileSync(join(BUNDLED_SEED, name), "utf-8"));
    }

    const kept = mkTemp("copy-kept");
    const keptMemory = join(kept, DEFAULT_MEMORY_REL);
    mkdirSync(keptMemory, { recursive: true });
    writeFileSync(join(keptMemory, "org.md"), readFileSync(join(BUNDLED_SEED, "org.md")));
    const team = "# Team practices\n\n- Affirmed: trunk-based development\n";
    writeFileSync(join(keptMemory, "team.md"), team, "utf-8");
    const res = runIntentCreate(kept);
    expect(res.status, `intent-create failed: ${res.stdout}\n${res.stderr}`).toBe(0);
    expect(readFileSync(join(keptMemory, "team.md"), "utf-8")).toBe(team);
    expect(readFileSync(join(keptMemory, "project.md"), "utf-8"))
      .toBe(readFileSync(join(BUNDLED_SEED, "project.md"), "utf-8"));
  });
  // === (e) AI-DLC'S PART OF THE TEAM'S ROOT FILES ===========================
  // A copy runtime leaves the team's .gitignore out; starting work in a copy
  // that config never ran in adds AI-DLC's part after the team's lines.
  test("e: starting work in an unconfigured copy adds AI-DLC's part to the team's .gitignore", () => {
    const proj = mkTemp("copy-root");
    cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(proj, ".claude"), { recursive: true });
    writeFileSync(join(proj, ".gitignore"), "node_modules\n.env.local\n", "utf-8");
    const res = runIntentCreate(proj);
    expect(res.status, `intent-create failed: ${res.stdout}\n${res.stderr}`).toBe(0);
    const block = readFileSync(join(REPO_ROOT, "dist", "claude", ".claude", "tools", "data", "root-blocks", "gitignore"), "utf-8");
    expect(readFileSync(join(proj, ".gitignore"), "utf-8")).toBe(
      `node_modules\n.env.local\n\n# BEGIN AI-DLC:gitignore\n${block.trim()}\n# END AI-DLC:gitignore\n`,
    );
  });

  // === (f) THE GRAPH ONCE THE TEAM'S FILES ARRIVE =============================
  test("f: a copy whose graph names neither team file names them for every stage after its first piece of work", () => {
    const proj = copyOfRuntime("graph-before");
    const graph = join(proj, ".claude", "tools", "data", "stage-graph.json");
    const stages = JSON.parse(readFileSync(graph, "utf-8")) as Array<{ rules_in_context?: Array<{ path: string }> }>;
    for (const stage of stages) {
      stage.rules_in_context = (stage.rules_in_context ?? []).filter((rule) => !/\/memory\/(team|project)\.md$/.test(rule.path));
    }
    writeFileSync(graph, `${JSON.stringify(stages, null, 2)}\n`);
    expect(namingStages(proj, "team.md")).toBe(0);
    const created = ownEngine(proj, ["intent", "create", "--scope", "mvp"]);
    expect(created.status, created.out).toBe(0);
    for (const name of ["team.md", "project.md"]) {
      expect(existsSync(join(proj, DEFAULT_MEMORY_REL, name)), name).toBe(true);
      expect(namingStages(proj, name), name).toBe(namingStages(join(REPO_ROOT, "dist", "claude"), name));
    }
  });

  test("f: a flat project from before the workspace layout, set up from the copy runtime, gets both files when its work moves in", () => {
    const proj = copyOfRuntime("flat");
    mkdirSync(join(proj, "aidlc-docs"), { recursive: true });
    writeFileSync(join(proj, "aidlc-docs", "aidlc-state.md"), "- **Current Stage**: requirements-analysis\n- **Workflow**: Build Auth Service\n");
    const created = ownEngine(proj, ["intent", "create", "--scope", "mvp"]);
    expect(created.status, created.out).toBe(0);
    expect(created.out).toContain("Migrated flat workspace into intent");
    for (const name of ["team.md", "project.md"]) {
      expect(readFileSync(join(proj, DEFAULT_MEMORY_REL, name), "utf-8"), name).toBe(readFileSync(join(BUNDLED_SEED, name), "utf-8"));
    }
  });

  test("f: a project that already holds team.md and project.md keeps its graph file as it is at its first piece of work", () => {
    const proj = mkTemp("graph-kept");
    cpSync(join(REPO_ROOT, "dist", "claude"), proj, { recursive: true });
    const graph = join(proj, ".claude", "tools", "data", "stage-graph.json");
    const before = { bytes: readFileSync(graph, "utf-8"), mtime: statSync(graph).mtimeMs };
    const created = ownEngine(proj, ["intent", "create", "--scope", "mvp"]);
    expect(created.status, created.out).toBe(0);
    expect(readFileSync(graph, "utf-8")).toBe(before.bytes);
    expect(statSync(graph).mtimeMs).toBe(before.mtime);
  });
});

// The Claude Code copy runtime's files, as a person copies them into a project.
function copyOfRuntime(tag: string): string {
  const proj = mkTemp(tag);
  const source = join(REPO_ROOT, "dist", "claude");
  const omitted = copyChannelOmits(projectionFiles(source).descriptor);
  for (const rel of walkFiles(source)) {
    if (omitted.has(rel.replaceAll("\\", "/"))) continue;
    mkdirSync(dirname(join(proj, rel)), { recursive: true });
    cpSync(join(source, rel), join(proj, rel));
  }
  return proj;
}

// The project's own engine, as its hooks and the agent run it.
function ownEngine(proj: string, args: string[]): { status: number; out: string } {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(AIDLC_|CLAUDE|KIRO_|CODEX_)/.test(name)) delete env[name];
  const res = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc.ts"), "engine", ...args], {
    cwd: proj,
    env,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  return { status: res.status ?? -1, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

// How many stages of the tree's stage graph name the memory file.
function namingStages(root: string, name: string): number {
  const graph = JSON.parse(readFileSync(join(root, ".claude", "tools", "data", "stage-graph.json"), "utf-8")) as
    Array<{ rules_in_context?: Array<{ path: string }> }>;
  return graph.filter((stage) => (stage.rules_in_context ?? []).some((rule) => rule.path.endsWith(`/memory/${name}`))).length;
}
