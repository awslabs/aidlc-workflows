// covers: function:loadRules
//
// t157 — the seeded workspace SHELL + re-rooted .gitignore (SEED).
//
// WHAT. dist/<harness>/ must ship a READY workspace shell so the very first
// /aidlc resolves with no --init (vision §9, three seeding moments — the SHELL
// is the install-time moment). SEED owns four shell pieces on top of P5's
// relocated method tree:
//   (1) aidlc/spaces/default/memory/      — the method DEFAULTS (P5 emits the
//       org/team/project + phases/<p>.md; SEED adds the templates/ FLOOR).
//   (2) aidlc/spaces/default/memory/templates/  — the TPL override-resolution
//       floor (empty but present, via a .gitkeep, so the sensor's default
//       lookup <projectDir>/aidlc/memory/templates is a clean miss, not a
//       missing-dir edge — aidlc-sensor.ts).
//   (3) aidlc/active-space                — the per-user space CURSOR, shipped
//       pointed at the always-present "default" so a fresh copy resolves the
//       default space with zero ceremony. GITIGNORED in the user's workspace
//       (§5.1), yet SHIPPED as part of the shell (the projected .gitignore
//       ignores it for the END USER).
//   (4) the per-harness NATIVE INCLUDE that points the CLI at the method tree
//       (Claude @-stub, Kiro CLI resources, Kiro IDE steering, Codex
//       AGENTS.md/AIDLC_RULES_DIR, OpenCode instructions) — P5 authored these;
//       SEED proves a FRESH COPY resolves through them.
//
// Plus the re-rooted .gitignore — now a PER-HARNESS artifact (net-new for
// Kiro/Codex, which shipped none): the committed-vs-ignored split re-rooted
// under aidlc/spaces/* (vision §5.1). Cursors (active-space, active-intent) +
// machine-local runtime (runtime-graph.json, .aidlc-*) are IGNORED; the shared
// work — memory, codekb, registry, state, AUDIT (per-clone shards under
// audit/), artifacts — is COMMITTED. The audit shards are committed WITHOUT a
// .gitattributes merge=union (which was proven to corrupt the multi-line audit
// blocks — the RESOLVED audit-shards decision).
//
// SCOPE BOUNDARY. SEED ships the SHELL only. The lazy per-space skeleton
// (intents/codekb/knowledge ensure-exists) + the workspace-scaffold→ensure-
// exists rename is P4's auto-create territory; the audit-shard WRITER/READER
// mechanism is P1 Step B's. This test asserts ONLY what SEED ships: the shell
// resolves + the gitignore split is correct. It must NOT assert a .migrated
// marker or a dummy intents/*/aidlc-state.md (that would defeat P1's
// flat-layout migration detection).
//
// Mechanism: file-inspection over the generated dist trees (zero tokens) +
// in-process loadRules() against a freshly-copied shell via the documented
// AIDLC_RULES_DIR seam (no LLM, no subprocess).

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, beforeEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { __resetGraphCache, loadRules } from "../../dist/claude/.claude/tools/aidlc-graph.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { HARNESS_MATRIX } from "../harness/harness-matrix.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const HARNESSES = HARNESS_MATRIX.map((harness) => harness.name);

// The shipped method tree for a harness: dist/<h>/aidlc/spaces/default/memory/.
const mem = (h: string, ...parts: string[]): string =>
  join(REPO_ROOT, "dist", h, "aidlc", "spaces", "default", "memory", ...parts);
// The shipped active-space cursor: dist/<h>/aidlc/active-space.
const activeSpace = (h: string): string =>
  join(REPO_ROOT, "dist", h, "aidlc", "active-space");
// The shipped per-harness gitignore: dist/<h>/.gitignore.
const gitignore = (h: string): string => join(REPO_ROOT, "dist", h, ".gitignore");

const tempDirs: string[] = [];
let savedRulesDir: string | undefined;
beforeEach(() => {
  savedRulesDir = process.env.AIDLC_RULES_DIR;
});
afterEach(() => {
  if (savedRulesDir === undefined) delete process.env.AIDLC_RULES_DIR;
  else process.env.AIDLC_RULES_DIR = savedRulesDir;
  __resetGraphCache();
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("t157 seeded workspace shell + re-rooted .gitignore (SEED)", () => {
  // === (a) dist-shell — every harness ships the full method DEFAULTS ========
  test("1: every harness ships the method defaults at aidlc/spaces/default/memory/", () => {
    for (const h of HARNESSES) {
      // The renamed method files (P5) — neutral names, NOT aidlc-*.md.
      for (const f of ["org.md", "team.md", "project.md"]) {
        expect(existsSync(mem(h, f)), `${h}: ${f}`).toBe(true);
      }
      for (const p of ["ideation", "inception", "construction", "operation"]) {
        expect(existsSync(mem(h, "phases", `${p}.md`)), `${h}: phases/${p}.md`).toBe(true);
      }
    }
  });

  // === (a) dist-shell — the TPL templates FLOOR ships (empty but present) ===
  test("2: every harness ships the templates/ floor (TPL override-resolution root)", () => {
    for (const h of HARNESSES) {
      const dir = mem(h, "templates");
      expect(existsSync(dir), `${h}: templates/ dir`).toBe(true);
      // The floor is empty-but-present — only the .gitkeep keeps the dir, NO
      // framework default templates ship (with no template, the sensor
      // requires no heading).
      const entries = readdirSync(dir);
      expect(entries, `${h}: templates/ holds only .gitkeep`).toEqual([".gitkeep"]);
    }
  });

  // === (a) dist-shell — the active-space cursor ships pointed at "default" ==
  test("3: every harness ships aidlc/active-space → \"default\"", () => {
    for (const h of HARNESSES) {
      expect(existsSync(activeSpace(h)), `${h}: active-space present`).toBe(true);
      // Exactly the bare space name + a trailing newline — a fresh copy resolves
      // the always-present default space with zero ceremony.
      expect(readFileSync(activeSpace(h), "utf-8").trim(), `${h}: active-space value`).toBe(
        "default",
      );
    }
  });

  // === (a) dist-shell — the per-harness NATIVE INCLUDE ships ================
  test("4: every harness ships its native include pointing at the method tree", () => {
    for (const harness of HARNESS_MATRIX) {
      if (harness.capabilities.memoryInclude === "claude-import") {
        const stub = readFileSync(join(harness.engineRoot, "rules", "aidlc.md"), "utf-8");
        expect(stub).toContain("@../../aidlc/.aidlc-engine/active-memory/org.md");
      } else if (harness.capabilities.memoryInclude === "kiro-resources") {
        const agent = JSON.parse(
          readFileSync(join(harness.engineRoot, "agents", "aidlc.json"), "utf-8"),
        ) as { resources: string[] };
        expect(agent.resources, harness.name).toContain(
          "file://aidlc/.aidlc-engine/active-memory/**/*.md",
        );
      } else if (harness.capabilities.memoryInclude === "kiro-steering") {
        const steering = readFileSync(
          join(harness.engineRoot, "steering", "aidlc-active-memory.md"),
          "utf-8",
        );
        expect(steering).toMatch(/^---\ninclusion: always\n---/);
        expect(steering).toContain(
          '<memory-file path="aidlc/spaces/default/memory/org.md">',
        );
      } else if (harness.capabilities.memoryInclude === "codex-engine") {
        // Codex has no ambient include: the engine hands each step its rules.
        const config = readFileSync(join(harness.engineRoot, "config.toml"), "utf-8");
        // Its AIDLC_RULES_DIR ships empty: it names no folder.
        expect(config).not.toMatch(/AIDLC_RULES_DIR = "[^"]/);
        expect(existsSync(harness.onboardingDist)).toBe(true);
      } else if (harness.capabilities.memoryInclude === "copilot-agents-md") {
        // Copilot: the project-root AGENTS.md's @-import lines are the
        // native include (both Copilot surfaces expand @-imports).
        const agentsMd = readFileSync(harness.onboardingDist, "utf-8");
        expect(agentsMd, harness.name).toContain("@aidlc/.aidlc-engine/active-memory/org.md");
      } else if (harness.capabilities.memoryInclude === "cursor-rule") {
        // Cursor: the alwaysApply rule lists the method files as plain paths
        // (no @-import expansion on Cursor); the sessionStart hook injects the
        // live workflow context. AGENTS.md is the auto-read rules file.
        const rule = readFileSync(join(harness.engineRoot, "rules", "aidlc.mdc"), "utf-8");
        expect(rule).toContain("alwaysApply: true");
        expect(rule).toContain("aidlc/.aidlc-engine/active-memory/org.md");
        expect(existsSync(harness.onboardingDist)).toBe(true);
      } else if (harness.capabilities.memoryInclude === "devin-rules") {
        // Devin: .devin/rules/aidlc.md is auto-loaded by Devin CLI (no
        // @-import chain). It points at the method tree in prose.
        const stub = readFileSync(join(harness.engineRoot, "rules", "aidlc.md"), "utf-8");
        expect(stub, harness.name).not.toMatch(/^@/m);
        expect(stub, harness.name).toContain("aidlc/spaces/default/memory/");
        expect(existsSync(harness.onboardingDist)).toBe(true);
      } else {
        // opencode: the instructions glob in the project-root opencode.json is
        // the native include surface; AGENTS.md is the auto-read rules file.
        const config = JSON.parse(
          readFileSync(join(harness.distRoot, "opencode.json"), "utf-8"),
        ) as { instructions: string[] };
        expect(config.instructions, harness.name).toContain(
          "aidlc/.aidlc-engine/active-memory/**/*.md",
        );
        expect(existsSync(harness.onboardingDist)).toBe(true);
      }
    }
  });

  // === (a) dist-shell — SEED ships ONLY the shell, not P1/P4 territory ======
  test("5: SEED ships an EMPTY shell — no lazy intents/codekb/knowledge, no migration marker", () => {
    // The vision §9 / plan boundary: SEED ships memory defaults + include +
    // active-space + templates floor + gitignore. It does NOT ship the lazy
    // per-space skeleton (intents/codekb/knowledge — P4 ensure-exists) and must
    // NOT ship anything P1's flat-layout migration detection keys off (a
    // .migrated marker, or a dummy intents/*/aidlc-state.md) — that would
    // silently orphan a legacy aidlc-docs/ tree on upgrade.
    for (const h of HARNESSES) {
      const spaceDefault = join(REPO_ROOT, "dist", h, "aidlc", "spaces", "default");
      // The ONLY thing under spaces/default/ is memory/ (the shipped method).
      expect(readdirSync(spaceDefault).sort(), `${h}: spaces/default/ holds only memory/`).toEqual([
        "memory",
      ]);
      // No detection-defeating signals anywhere under the shipped aidlc/ shell.
      const aidlcRoot = join(REPO_ROOT, "dist", h, "aidlc");
      expect(existsSync(join(aidlcRoot, "spaces", "default", "intents")), `${h}: no intents/`).toBe(
        false,
      );
      expect(existsSync(join(aidlcRoot, ".migrated")), `${h}: no .migrated marker`).toBe(false);
    }
  });

  // === (b) fresh-copy readiness — the shell + include resolve on a copy =====
  test("6: a FRESH COPY of dist/<h>/ resolves the method through the shipped shell", () => {
    // Simulate the install moment: copy the whole dist tree into an empty
    // workspace, then resolve the method the way AIDLC's own resolver does —
    // point loadRules at the copied shell's memory tree (the AIDLC_RULES_DIR
    // seam is exactly what the packager / a real install set). A ready shell
    // resolves the four-layer chain (org→team→project→phase) with no --init.
    for (const h of HARNESSES) {
      const ws = mkdtempSync(join(tmpdir(), `aidlc-t157-${h}-`));
      tempDirs.push(ws);
      cpSync(join(REPO_ROOT, "dist", h), ws, { recursive: true });
      const copiedMemory = join(ws, "aidlc", "spaces", "default", "memory");
      expect(existsSync(copiedMemory), `${h}: copied shell has the method tree`).toBe(true);
      process.env.AIDLC_RULES_DIR = copiedMemory;
      __resetGraphCache();
      const scopes = loadRules()
        .map((r) => r.scope)
        .sort();
      // org/team/project are always present in the shipped defaults; phase rules
      // attach the four phase files — so the resolved set spans all four layers.
      expect(scopes, `${h}: resolved layers on a fresh copy`).toContain("org");
      expect(scopes, `${h}: resolved layers on a fresh copy`).toContain("team");
      expect(scopes, `${h}: resolved layers on a fresh copy`).toContain("project");
      expect(scopes, `${h}: resolved layers on a fresh copy`).toContain("phase");
    }
  });

  // === (c) the re-rooted .gitignore — every harness ships one ===============
  test("7: every harness ships exactly its declared project-root regular files", () => {
    for (const harness of HARNESS_MATRIX) {
      const actualRootFiles = readdirSync(harness.distRoot, { withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => entry.name)
        .sort();
      expect(actualRootFiles, `${harness.name}: project-root regular files`).toEqual(
        harness.capabilities.rootFiles.filter((file) => !file.includes("/")).sort(),
      );
      // A root file in a project folder (Copilot's .vscode/settings.json).
      for (const nested of harness.capabilities.rootFiles.filter((file) => file.includes("/"))) {
        expect(statSync(join(harness.distRoot, nested)).isFile(), `${harness.name}: ${nested}`).toBe(true);
      }
    }
  });

  // === (c) the re-rooted .gitignore — CURSORS + runtime IGNORED =============
  test("8: the gitignore IGNORES the per-user cursors + machine-local runtime", () => {
    for (const h of HARNESSES) {
      const gi = readFileSync(gitignore(h), "utf-8");
      const lines = gi.split("\n").map((l) => l.trim());
      // The team's file shows AI-DLC's part under one plain line naming it.
      expect(lines.filter((l) => l.startsWith("#")), `${h}: one comment line`).toEqual([
        "# AI-DLC: local working files",
      ]);
      // The two session cursors (re-rooted under aidlc/).
      expect(lines, `${h}: ignores aidlc/active-space`).toContain("aidlc/active-space");
      expect(lines, `${h}: ignores active-space create staging`).toContain(
        "aidlc/.aidlc-active-space-*.tmp",
      );
      expect(lines, `${h}: ignores active-intent`).toContain(
        "aidlc/spaces/*/intents/active-intent",
      );
      // Machine-local runtime / derived.
      expect(lines, `${h}: ignores per-intent runtime-graph.json`).toContain(
        "aidlc/spaces/*/intents/*/runtime-graph.json",
      );
      expect(lines, `${h}: ignores pre-intent .aidlc-*`).toContain(
        "aidlc/spaces/*/intents/.aidlc-*",
      );
      expect(lines, `${h}: ignores per-intent .aidlc-*`).toContain(
        "aidlc/spaces/*/intents/*/.aidlc-*",
      );
      expect(lines, `${h}: ignores engine-shaped sensor caches at any depth`).toContain(
        "**/aidlc/spaces/*/intents/**/.aidlc-engine/",
      );
      if (h === "cursor") {
        expect(lines, "cursor: ignores the primary subagent ledger").toContain(
          "aidlc/.aidlc-cursor-subagents/",
        );
        expect(lines, "cursor: ignores independent delegation witnesses").toContain(
          "aidlc/.aidlc-cursor-subagent-*.json",
        );
      }

      const repo = mkdtempSync(join(tmpdir(), `aidlc-t157-gitignore-${h}-`));
      tempDirs.push(repo);
      expect(spawnSync("git", ["init", "-q"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: repo }).status, `${h}: git init`).toBe(0);
      writeFileSync(join(repo, ".gitignore"), gi, "utf-8");
      const nestedSensorCache =
        "packages/api/aidlc/spaces/default/intents/.aidlc-engine/sensors/x";
      expect(
        spawnSync("git", ["check-ignore", "-q", nestedSensorCache], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: repo }).status,
        `${h}: nested sensor cache is functionally ignored`,
      ).toBe(0);

      // The flat-layout ignore rules are GONE (no leftover aidlc-docs/ leaf).
      const hasActiveIgnore = (pat: string): boolean =>
        lines.some((l) => l === pat); // an ignore rule, not the in-comment mention
      expect(hasActiveIgnore("aidlc-docs/audit.md"), `${h}: no flat aidlc-docs/audit.md ignore`).toBe(
        false,
      );
      expect(
        hasActiveIgnore("aidlc-docs/runtime-graph.json"),
        `${h}: no flat aidlc-docs/runtime-graph.json ignore`,
      ).toBe(false);
    }
  });

  // A request the agent wrote for the engine stays in its folder when the
  // command never went ahead; the person's words are never theirs to commit.
  // The folder inside aidlc/.aidlc-engine/ is ignored by that folder's own
  // .gitignore; the shared block keeps the earlier folder's line for a
  // teammate still on an earlier release.
  test("8b: the gitignore ignores a request left in the earlier request folder", () => {
    const EARLIER_REQUEST_TEXT_DIR = "aidlc/.aidlc-request-text";
    for (const h of HARNESSES) {
      const gi = readFileSync(gitignore(h), "utf-8");
      expect(gi.split("\n").map((l) => l.trim()), `${h}: ignores the request folder`).toContain(
        `${EARLIER_REQUEST_TEXT_DIR}/`,
      );
      const repo = mkdtempSync(join(tmpdir(), `aidlc-t157-request-${h}-`));
      tempDirs.push(repo);
      expect(spawnSync("git", ["init", "-q"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: repo }).status, `${h}: git init`).toBe(0);
      writeFileSync(join(repo, ".gitignore"), gi, "utf-8");
      expect(
        spawnSync("git", ["check-ignore", "-q", `${EARLIER_REQUEST_TEXT_DIR}/request.txt`], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: repo }).status,
        `${h}: a left request is functionally ignored`,
      ).toBe(0);
    }
  });

  // === (c) the re-rooted .gitignore — audit SHARDS committed, NO merge=union =
  test("9: audit shards (audit/*.md) are COMMITTED — no active ignore rule, no merge=union", () => {
    for (const h of HARNESSES) {
      const gi = readFileSync(gitignore(h), "utf-8");
      const lines = gi.split("\n").map((l) => l.trim());
      // The shard path must NOT have an ACTIVE ignore rule (a bare leaf line).
      const isIgnoreRule = (l: string): boolean => l.length > 0 && !l.startsWith("#");
      const ignoresAuditShards = lines.some(
        (l) => isIgnoreRule(l) && /audit\/.*\.md$/.test(l),
      );
      expect(ignoresAuditShards, `${h}: audit/*.md must stay committed (no ignore rule)`).toBe(
        false,
      );
      const ignoresWholeAudit = lines.some(
        (l) => isIgnoreRule(l) && (l === "aidlc-docs/audit.md" || /\/audit\.md$/.test(l)),
      );
      expect(ignoresWholeAudit, `${h}: no single-audit-file ignore`).toBe(false);
    }
    // The RESOLVED decision forbids a .gitattributes merge driver anywhere in
    // what ships (merge=union corrupts the multi-line audit blocks; per-clone
    // shards make a merge driver unnecessary): AI-DLC's .gitattributes part, at
    // a tree's root and in its root-blocks copy, sets none.
    const shippedAttributes = HARNESSES.flatMap((h) => {
      const distRoot = join(REPO_ROOT, "dist", h);
      return (readdirSync(distRoot, { recursive: true }) as string[])
        .map((rel) => rel.replaceAll("\\", "/"))
        .filter((rel) => rel === ".gitattributes" || rel.endsWith("/tools/data/root-blocks/gitattributes"))
        .map((rel) => join(distRoot, rel));
    });
    expect(shippedAttributes.length, "AI-DLC's .gitattributes part ships somewhere").toBeGreaterThan(0);
    for (const file of shippedAttributes) {
      // Git skips a comment line, which sets nothing; the part's own comment may say "merge requests".
      const attributeLines = readFileSync(file, "utf-8").split(/\r?\n/).filter((line) => !line.trim().startsWith("#"));
      expect(attributeLines.join("\n"), file).not.toMatch(/\bmerge(=|\s|$)/m);
    }
  });

  // === (c) the re-rooted .gitignore: the committed set stays committed ====
  test("10: the committed set (memory/codekb/registry/state/audit/artifacts) is never ignored", () => {
    // The committed paths carry no ignore rule; git itself checks them, so a
    // future edit can't silently drop a committed family into the ignore set.
    const record = "aidlc/spaces/default/intents/20260101-feature";
    const committed = [
      "aidlc/spaces/default/memory/team.md",
      "aidlc/spaces/default/codekb/app/architecture.md",
      "aidlc/spaces/default/intents/intents.json",
      `${record}/aidlc-state.md`,
      `${record}/audit/host-clone.md`,
      `${record}/inception/requirements-analysis/requirements.md`,
    ];
    for (const h of HARNESSES) {
      const repo = mkdtempSync(join(tmpdir(), `aidlc-t157-committed-${h}-`));
      tempDirs.push(repo);
      expect(spawnSync("git", ["init", "-q"], { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), cwd: repo }).status, `${h}: git init`).toBe(0);
      writeFileSync(join(repo, ".gitignore"), readFileSync(gitignore(h), "utf-8"), "utf-8");
      const checked = spawnSync("git", ["check-ignore", "--no-index", ...committed], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        cwd: repo,
        encoding: "utf-8",
      });
      // Exit 1 with no output: git ignores none of them.
      expect(checked.stdout, `${h}: committed paths that are ignored`).toBe("");
      expect(checked.status, `${h}: git check-ignore`).toBe(1);
    }
  });
});
