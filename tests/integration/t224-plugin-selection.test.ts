// covers: subcommand:aidlc-utility:select-plugins, audit:PLUGIN_SELECTION_CHANGED, function:pluginsEnabled,
// function:compileStageGraph, function:mergeComposedScopes

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_RUNTIME_CASE_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { readAllAuditShards } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import {
  AIDLC_MEMORY_SRC,
  AIDLC_SRC,
  runOrchestrateNext,
} from "../harness/fixtures.ts";
import {
  buildPluginProjection,
  composePluginFixture,
  copyHarnessInstall,
} from "../harness/plugin-kit.ts";
import { typedHarnessName } from "../../core/tools/aidlc-runtime-paths.ts";

const BUN = process.execPath;
const TIMEOUT_MS = NATIVE_FIXTURE_SETUP_TIMEOUT_MS;
setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
const PLUGIN = "test-pro";
const STAGE_TABLE_BEGIN =
  `<!-- BEGIN: compiled stage graph via \`${withCopyLaunchOptions("bun .claude/tools/aidlc.ts engine gen stage-table")}\` - do NOT hand-edit -->`;
const STAGE_TABLE_END = "<!-- END: compiled stage graph -->";

function copyClaudeInstall(project: string): void {
  mkdirSync(project, { recursive: true });
  cpSync(AIDLC_SRC, join(project, ".claude"), { recursive: true });
  if (existsSync(AIDLC_MEMORY_SRC)) {
    cpSync(AIDLC_MEMORY_SRC, join(project, "aidlc"), { recursive: true });
  }
}

function composeTestPro(project: string, pluginBuilt: string): void {
  const compose = spawnSync(BUN, [join(pluginBuilt, "hooks", "compose.ts")], {
    cwd: project,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    env: {
      ...process.env,
      CLAUDE_PLUGIN_ROOT: pluginBuilt,
      CLAUDE_PROJECT_DIR: project,
      AIDLC_HARNESS_DIR: ".claude",
    },
  });
  if (compose.status !== 0) throw new Error(`compose.ts failed: ${compose.stderr}`);
}

function graphPath(project: string): string {
  return join(project, ".claude", "tools", "data", "stage-graph.json");
}

function gridPath(project: string): string {
  return join(project, ".claude", "tools", "data", "scope-grid.json");
}

function harnessPath(project: string): string {
  return join(project, ".claude", "tools", "data", "harness.json");
}

interface GraphStage {
  slug?: string;
  enabled?: false;
  produces?: string[];
  sensors?: string[];
  plugin?: string;
}
function graph(project: string): GraphStage[] {
  return JSON.parse(readFileSync(graphPath(project), "utf-8"));
}

function grid(project: string): Record<string, { stages: Record<string, string> }> {
  return JSON.parse(readFileSync(gridPath(project), "utf-8"));
}

function runUtility(project: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  return spawnSync(BUN, [join(project, ".claude", "tools", "aidlc-utility.ts"), ...args], {
    cwd: project,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: project,
      AIDLC_HARNESS_DIR: ".claude",
      ...env,
    },
  });
}

function surfaceSnapshot(root: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  const visit = (directory: string, prefix: string): void => {
    for (const entry of readdirSync(directory).sort()) {
      const path = join(directory, entry);
      const rel = prefix ? `${prefix}/${entry}` : entry;
      if (lstatSync(path).isDirectory()) visit(path, rel);
      else snapshot[rel] = readFileSync(path).toString("base64");
    }
  };
  visit(root, "");
  return snapshot;
}

function recordHumanTurn(project: string): void {
  const result = spawnSync(BUN, [join(project, ".claude", "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: project,
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
    env: {
      ...process.env,
      CLAUDE_PROJECT_DIR: project,
      AIDLC_HARNESS_DIR: ".claude",
    },
  });
  if (result.status !== 0) throw new Error(`record-human-turn failed: ${result.stderr}`);
}

function runOrchestrate(project: string, args: string[]) {
  const result = runOrchestrateNext(
    join(project, ".claude", "tools", "aidlc-orchestrate.ts"),
    project,
    args,
    {
      cwd: project,
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: project,
        AIDLC_HARNESS_DIR: ".claude",
      },
    },
  );
  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

function stageTableRegion(project: string): string {
  const skill = readFileSync(join(project, ".claude", "skills", "aidlc", "tables.md"), "utf-8");
  const begin = skill.indexOf(STAGE_TABLE_BEGIN);
  const end = skill.indexOf(STAGE_TABLE_END, begin);
  expect(begin).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(begin);
  return skill.slice(begin, end + STAGE_TABLE_END.length);
}

function auditField(body: string, ev: string, key: string): string {
  let matched = false;
  for (const line of body.split("\n")) {
    if (line.startsWith("## ") || line === "---") {
      matched = false;
      continue;
    }
    if (line.startsWith("**Event**: ")) {
      matched = line === `**Event**: ${ev}`;
      continue;
    }
    if (matched && line.startsWith("**")) {
      const stripped = line.replace(/^\*\*/, "");
      const pos = stripped.indexOf("**: ");
      if (pos > 0) {
        const label = stripped.slice(0, pos);
        const value = stripped.slice(pos + 4);
        if (label === key) return value;
      }
    }
  }
  return "";
}

function writeSortedGrid(project: string, scopeGrid: Record<string, { stages: Record<string, string> }>): void {
  const sorted: Record<string, { stages: Record<string, string> }> = {};
  for (const key of Object.keys(scopeGrid).sort()) sorted[key] = scopeGrid[key];
  writeFileSync(gridPath(project), `${JSON.stringify(sorted, null, 2)}\n`, "utf-8");
}

describe("t224 plugin selection - install chooses visible plugin surfaces", () => {
  let tmp: string;
  let pluginBuilt: string;
  let project: string;

  beforeAll(() => {
    tmp = mkdtempSync(join(tmpdir(), "aidlc-t224-"));
    pluginBuilt = join(tmp, "plugin", "claude");
    buildPluginProjection(PLUGIN, "claude", pluginBuilt);
    project = composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: join(tmp, "proj"),
      pluginBuilt,
    }).projectDir;
  }, TIMEOUT_MS);

  afterAll(() => {
    if (tmp && existsSync(tmp)) rmSync(tmp, { recursive: true, force: true });
  });

  test("selecting test-pro disables core surfaces but keeps bootstrap and full graph", () => {
    const fullGraphBefore = readFileSync(graphPath(project), "utf-8");

    const selected = runUtility(project, ["select-plugins", "test-pro"]);
    expect(selected.status).toBe(0);
    const audit = readAllAuditShards(project);
    expect(auditField(audit, "PLUGIN_SELECTION_CHANGED", "Previous Selection")).toBe("all enabled (no selection)");
    expect(auditField(audit, "PLUGIN_SELECTION_CHANGED", "New Selection")).toBe("test-pro");

    const harness = JSON.parse(readFileSync(harnessPath(project), "utf-8"));
    expect(harness.plugins).toEqual(["test-pro"]);

    const nodes = graph(project);
    expect(nodes.find((s) => s.slug === "code-generation")?.enabled).toBe(false);
    expect(nodes.find((s) => s.slug === "test-pro-integration")?.enabled).toBeUndefined();
    expect(nodes.find((s) => s.slug === "workspace-scaffold")?.enabled).toBeUndefined();

    const runners = join(project, ".claude", "skills");
    expect(existsSync(join(runners, "test-pro-integration", "SKILL.md"))).toBe(true);
    expect(existsSync(join(runners, "test-pro-validation", "SKILL.md"))).toBe(true);
    expect(existsSync(join(runners, "aidlc-code-generation", "SKILL.md"))).toBe(false);
    expect(existsSync(join(runners, "aidlc-feature", "SKILL.md"))).toBe(false);

    const scopeGrid = grid(project);
    expect(Object.keys(scopeGrid)).toEqual(["test-pro-validation"]);
    expect(scopeGrid["test-pro-validation"].stages["workspace-scaffold"]).toBe("EXECUTE");
    expect(scopeGrid["test-pro-validation"].stages["test-pro-integration"]).toBe("EXECUTE");
    expect(scopeGrid["test-pro-validation"].stages["code-generation"]).toBeUndefined();

    const table = stageTableRegion(project);
    expect(table).toContain("| workspace-scaffold |");
    expect(table).toContain("| test-pro-integration |");
    expect(table).not.toContain("| code-generation |");

    const doctor = runUtility(project, ["doctor", "--verbose"]);
    expect(doctor.status).toBe(0);
    expect(doctor.stdout).toContain("Enabled plugins: test-pro");

    const both = runUtility(project, ["select-plugins", "aidlc,test-pro"]);
    expect(both.status).toBe(0);
    expect(readFileSync(graphPath(project), "utf-8")).toBe(fullGraphBefore);
  });

  test("selecting aidlc prunes test-pro runners while plugin files remain installed", () => {
    const selected = runUtility(project, ["select-plugins", "aidlc"]);
    expect(selected.status).toBe(0);

    expect(existsSync(join(project, ".claude", "skills", "test-pro-integration", "SKILL.md"))).toBe(false);
    expect(existsSync(join(project, ".claude", "skills", "test-pro-validation", "SKILL.md"))).toBe(false);
    expect(existsSync(join(project, ".claude", "aidlc-common", "stages", "construction", "test-pro-integration.md"))).toBe(true);
    expect(graph(project).find((s) => s.slug === "test-pro-integration")?.enabled).toBe(false);
  });

  // The orphan-contribution case: disabling a plugin must also remove what
  // compose merged into CORE stage source (structural adds via the sidecar,
  // prose fragments via their sentinel markers) - otherwise the disabled
  // plugin keeps steering enabled stages. Re-composing after re-enable
  // restores everything.
  test("disabling a plugin strips its merged contributions; recompose restores them", () => {
    const proj = join(tmp, "strip");
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: proj,
      pluginBuilt,
    });

    const stagePath = join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md");
    const sidecar = join(proj, ".claude", "tools", "data", "plugin-contrib-test-pro.json");
    const composed = readFileSync(stagePath, "utf-8");
    expect(composed).toContain("test-pro-regression-suite");
    expect(composed).toContain("Step 8a (test-pro)");
    expect(existsSync(sidecar)).toBe(true);
    const composedSidecar = readFileSync(sidecar, "utf-8");
    expect(composedSidecar).toContain('"fragments"');

    const disable = runUtility(proj, ["select-plugins", "aidlc"]);
    expect(disable.status).toBe(0);
    expect(disable.stdout).toContain(
      "What test-pro added to other stages and agents, and its rules and templates, is taken out; turn test-pro back on and they return at the next session start.",
    );
    const stripped = readFileSync(stagePath, "utf-8");
    expect(stripped).not.toContain("test-pro-regression-suite");
    expect(stripped).not.toContain("Step 8a (test-pro)");
    expect(stripped).not.toContain("<!-- plugin:test-pro:");
    expect(existsSync(sidecar)).toBe(false);
    // The compiled core node no longer carries the plugin's merged entries.
    const bat = graph(proj).find((s) => s.slug === "build-and-test");
    expect(bat?.produces).not.toContain("test-pro-regression-suite");
    expect((bat?.sensors ?? []).includes("coverage-threshold")).toBe(false);

    // Re-enable + re-compose = byte-identical restoration of the merges.
    const enable = runUtility(proj, ["select-plugins", "aidlc,test-pro"]);
    expect(enable.status).toBe(0);
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: proj,
      pluginBuilt,
      copyInstall: false,
    });
    const restored = readFileSync(stagePath, "utf-8");
    expect(restored).toBe(composed);
    expect(existsSync(sidecar)).toBe(true);
    expect(readFileSync(sidecar, "utf-8")).toBe(composedSidecar);
  });

  test("compose does not merge contributions for a plugin the selection disables", () => {
    const proj = join(tmp, "no-merge-disabled");
    copyHarnessInstall("claude", proj);
    // Pre-select core only, THEN compose: the plugin's stages copy (filtered
    // at runtime) but its contributions must NOT weld into core stage source.
    const harness = JSON.parse(readFileSync(harnessPath(proj), "utf-8"));
    harness.plugins = ["aidlc"];
    writeFileSync(harnessPath(proj), `${JSON.stringify(harness, null, 2)}\n`);
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: proj,
      pluginBuilt,
      copyInstall: false,
    });
    const body = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect(body).not.toContain("test-pro-regression-suite");
    expect(body).not.toContain("Step 8a (test-pro)");
  });

  test("unknown plugin names hard-fail and list valid names", () => {
    for (const [selection, expected] of [
      ["aidlc,nope", "Unknown plugin name: nope. Valid plugins: "],
      ["aidlc,nope,nope", "Unknown plugin name: nope. Valid plugins: "],
      ["aidlc,nope,bogus", "Unknown plugin names: bogus, nope. Valid plugins: "],
    ] as const) {
      const result = runUtility(project, ["select-plugins", selection]);
      expect(result.status, selection).not.toBe(0);
      expect(result.stderr, selection).toContain(expected);
      expect(result.stderr, selection).toContain("aidlc");
      expect(result.stderr, selection).toContain("test-pro");
    }
  });

  test("a composed plugin that owns no stage or scope can be selected, and disabling it strips its sensors (#1590)", () => {
    const proj = join(tmp, "contribution-only");
    composePluginFixture({ plugin: PLUGIN, harness: "claude", projectDir: proj, pluginBuilt });
    const claude = join(proj, ".claude");
    for (const phase of readdirSync(join(claude, "aidlc-common", "stages"))) {
      for (const file of readdirSync(join(claude, "aidlc-common", "stages", phase))) {
        if (file.startsWith(`${PLUGIN}-`)) rmSync(join(claude, "aidlc-common", "stages", phase, file));
      }
    }
    for (const file of readdirSync(join(claude, "scopes"))) {
      if (file.startsWith(`${PLUGIN}-`)) rmSync(join(claude, "scopes", file));
    }
    const compile = spawnSync(BUN, [join(claude, "tools", "aidlc-graph.ts"), "compile"], {
      cwd: proj,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    expect(compile.status, compile.stderr).toBe(0);
    const buildSensors = () => graph(proj).find((s) => s.slug === "build-and-test")?.sensors ?? [];
    expect(graph(proj).some((s) => s.plugin === PLUGIN)).toBe(false);
    expect(buildSensors()).toContain("coverage-threshold");

    const both = runUtility(proj, ["select-plugins", `aidlc,${PLUGIN}`]);
    expect(both.status, both.stderr).toBe(0);
    expect(buildSensors()).toContain("coverage-threshold");

    const core = runUtility(proj, ["select-plugins", "aidlc"]);
    expect(core.status, core.stderr).toBe(0);
    expect(core.stdout).toContain(`What ${PLUGIN} added to other stages and agents, and its rules and templates, is taken out;`);
    expect(buildSensors()).not.toContain("coverage-threshold");
    expect(buildSensors()).not.toContain("requirement-coverage");
  });

  // Disabling a plugin an ACTIVE workflow depends on would strand it: the
  // state file's scope out-ranks --scope, so every later /aidlc hard-errors
  // with no in-band recovery. select-plugins must refuse, and doctor must
  // flag a selection (written before this guard, or hand-edited) that
  // already strands one.
  function seedActiveWorkflow(proj: string, scope: string, extraStageRow = ""): string {
    const dirName = "strand-probe-deadbeef";
    const intentDir = join(proj, "aidlc", "spaces", "default", "intents", dirName);
    mkdirSync(intentDir, { recursive: true });
    writeFileSync(
      join(proj, "aidlc", "spaces", "default", "intents", "intents.json"),
      `${JSON.stringify([{ uuid: "deadbeef-0000-4000-8000-000000000000", slug: "strand-probe", dirName, scope, status: "in-flight" }], null, 2)}\n`,
    );
    // The Stage Progress row delimiter is the em dash (parseCheckboxes'
    // format), written as an escape so the byte is deliberate, not cosmetic.
    const dash = "\u2014";
    writeFileSync(
      join(intentDir, "aidlc-state.md"),
      [
        "# AI-DLC State Tracking",
        "",
        "## Project Information",
        "- **Project**: strand probe",
        `- **Scope**: ${scope}`,
        "",
        "## Stage Progress",
        "",
        "### CONSTRUCTION PHASE",
        `- [ ] code-generation ${dash} EXECUTE`,
        ...(extraStageRow ? [extraStageRow] : []),
        "",
        "## Current Status",
        "- **Status**: Running",
        "",
      ].join("\n"),
    );
    return intentDir;
  }

  // A plugin's update is the third way one of its stages leaves a project. A
  // live run synced a plugin whose 0.2.0 renamed the stage a piece of work was
  // waiting at: sync said "complete", the stage left the graph, doctor reported
  // nothing, and the work's next step answered "resolved by routing but not
  // found in the compiled graph". The update is held while that work is open.
  test("plugin sync holds an update that drops a stage open work still has ahead", () => {
    const proj = join(tmp, "strand-update");
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: proj,
      pluginBuilt,
    });
    seedActiveWorkflow(proj, "feature", `- [ ] test-pro-integration ${"\u2014"} EXECUTE`);
    // The next version of the same plugin: its integration stage has a new name.
    const updated = join(tmp, "strand-update-plugin");
    cpSync(pluginBuilt, updated, { recursive: true });
    const renamed = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const at = join(dir, entry.name);
        if (entry.isDirectory()) renamed(at);
        else if (/\.(md|json)$/.test(entry.name)) {
          const text = readFileSync(at, "utf-8");
          const next = text.replace(/test-pro-integration(?!-)/g, "test-pro-seams").replace(/"version": "[^"]+"/, '"version": "9.0.0"');
          if (next !== text) writeFileSync(at, next);
        }
      }
    };
    renamed(updated);
    const oldStage = join(updated, "stages", "construction", "test-pro-integration.md");
    writeFileSync(join(updated, "stages", "construction", "test-pro-seams.md"), readFileSync(oldStage, "utf-8"));
    rmSync(oldStage);
    const sync = (root = updated) =>
      spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-plugin.ts"), "sync", "--plugin-root", root, "--project-dir", proj], {
        cwd: proj,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
      });
    // The version in use was composed by a sync, as an install's is.
    const first = sync(pluginBuilt);
    expect(first.status, first.stderr).toBe(0);
    const was = JSON.parse(readFileSync(join(pluginBuilt, ".claude-plugin", "plugin.json"), "utf-8")).version;
    const stages = join(proj, ".claude", "aidlc-common", "stages", "construction");
    const heldRecord = join(proj, ".claude", "tools", "data", "plugin-held-test-pro.json");
    const before = surfaceSnapshot(join(proj, ".claude", "aidlc-common"));

    const held = sync();
    expect(held.status, held.stderr).toBe(0);
    expect(held.stdout).toContain("plugin sync complete: 0 plugin(s)");
    expect(held.stdout).toContain(
      `test-pro stays at ${was} as composed before: test-pro 9.0.0 no longer has the stage test-pro-integration, ` +
        "which `default/strand-probe-deadbeef` still has ahead. Finish or archive that work (",
    );
    expect(held.stdout).toContain("and the update composes at the next session start.");
    // The composed version stays whole, and the hold is on record for list and doctor.
    expect(existsSync(join(stages, "test-pro-integration.md"))).toBe(true);
    expect(existsSync(join(stages, "test-pro-seams.md"))).toBe(false);
    expect(surfaceSnapshot(join(proj, ".claude", "aidlc-common"))).toEqual(before);
    expect(JSON.parse(readFileSync(heldRecord, "utf-8")).version).toBe("9.0.0");
    // Said once: the same sync again holds it and repeats nothing.
    const again = sync();
    expect(again.status, again.stderr).toBe(0);
    expect(again.stdout).not.toContain("no longer has the stage");
    expect(existsSync(join(stages, "test-pro-integration.md"))).toBe(true);

    // The step the line names lets the update through.
    const archived = runUtility(proj, ["intent", "archive", "strand-probe-deadbeef", "--reason", "its stage is renamed"]);
    expect(archived.status, archived.stderr).toBe(0);
    const composed = sync();
    expect(composed.status, composed.stderr).toBe(0);
    expect(composed.stdout).toContain("plugin sync complete: 1 plugin(s)");
    expect(existsSync(join(stages, "test-pro-seams.md"))).toBe(true);
    expect(existsSync(join(stages, "test-pro-integration.md"))).toBe(false);
    expect(existsSync(heldRecord)).toBe(false);
  });

  test("select-plugins refuses to strand an active workflow's scope", () => {
    const proj = join(tmp, "strand-scope");
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: proj,
      pluginBuilt,
    });
    const intentDir = seedActiveWorkflow(proj, "test-pro-validation");

    const result = runUtility(proj, ["select-plugins", "aidlc"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("plugin select refused");
    // die() JSON-encodes the message, so quotes arrive escaped - assert on
    // quote-free substrings.
    expect(result.stderr).toContain("test-pro-validation");
    expect(result.stderr).toContain("owned by plugin");
    // It names the step that works: a parked workflow still blocks the change
    // (it needs its plugin to resume), an archived one does not.
    expect(result.stderr).toContain("Complete or archive the workflow(s) first");
    expect(result.stderr).toContain("intent archive");
    const archived = runUtility(proj, ["intent", "archive", "strand-probe-deadbeef", "--reason", "turning its plugin off"]);
    expect(archived.status, archived.stderr).toBe(0);
    const deselected = runUtility(proj, ["select-plugins", "aidlc"]);
    expect(deselected.status, deselected.stderr).toBe(0);
    expect(runUtility(proj, ["select-plugins", "aidlc", PLUGIN]).status).toBe(0);
    const unarchived = runUtility(proj, ["intent", "unarchive", "strand-probe-deadbeef"]);
    expect(unarchived.status, unarchived.stderr).toBe(0);

    // A completed workflow no longer blocks the same change.
    const state = join(intentDir, "aidlc-state.md");
    writeFileSync(state, readFileSync(state, "utf-8").replace("- **Status**: Running", "- **Status**: Completed"));
    const after = runUtility(proj, ["select-plugins", "aidlc"]);
    expect(after.status).toBe(0);
  });

  test("select-plugins refuses to strand a pending plugin-owned EXECUTE stage under a core scope", () => {
    const proj = join(tmp, "strand-stage");
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: proj,
      pluginBuilt,
    });
    seedActiveWorkflow(proj, "feature", `- [ ] test-pro-integration ${"\u2014"} EXECUTE`);

    const result = runUtility(proj, ["select-plugins", "aidlc"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("pending stage");
    expect(result.stderr).toContain("test-pro-integration");
  });

  // The other way a plugin leaves a project: it is gone from the host's list
  // and `plugin list` names `plugin sync --prune-missing` to remove what it
  // added. A live run pruned a plugin whose stage a piece of work was waiting
  // at: select-plugins had refused the same change a moment before, prune
  // removed the stage, doctor reported nothing, and the work could no longer
  // carry on, skip the stage or jump past it.
  test("plugin sync --prune-missing refuses to strand an active workflow, as select-plugins does", () => {
    const proj = join(tmp, "strand-prune");
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: proj,
      pluginBuilt,
    });
    seedActiveWorkflow(proj, "feature", `- [ ] test-pro-integration ${"\u2014"} EXECUTE`);
    // The host lists its plugins, and this one is no longer among them.
    const registry = join(tmp, "strand-prune-installed.json");
    const settings = join(tmp, "strand-prune-settings.json");
    writeFileSync(registry, '{"version":2,"plugins":{}}\n');
    writeFileSync(settings, "{}\n");
    const prune = () =>
      spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc-plugin.ts"), "sync", "--prune-missing", "--yes", "--project-dir", proj], {
        cwd: proj,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env: {
          ...process.env,
          CLAUDE_PROJECT_DIR: proj,
          AIDLC_HARNESS_DIR: ".claude",
          AIDLC_CLAUDE_PLUGIN_REGISTRY: registry,
          AIDLC_CLAUDE_SETTINGS: settings,
        },
      });
    const stage = join(proj, ".claude", "aidlc-common", "stages", "construction", "test-pro-integration.md");
    const before = surfaceSnapshot(join(proj, ".claude"));

    const refused = prune();
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("plugin sync --prune-missing refused: removing test-pro would strand 1 active workflow");
    expect(refused.stderr).toContain('has pending stage "test-pro-integration" owned by plugin "test-pro"');
    expect(refused.stderr).toContain("Complete or archive the workflow(s) first");
    expect(refused.stderr).toContain("To keep the plugin instead, leave it as it is, or install it in your host again.");
    // Nothing was removed.
    expect(existsSync(stage)).toBe(true);
    expect(surfaceSnapshot(join(proj, ".claude"))).toEqual(before);

    // The step the refusal names lets the same command through.
    const archived = runUtility(proj, ["intent", "archive", "strand-probe-deadbeef", "--reason", "its plugin is gone"]);
    expect(archived.status, archived.stderr).toBe(0);
    const pruned = prune();
    expect(pruned.status, pruned.stderr).toBe(0);
    expect(pruned.stdout).toContain("pruned 1 missing plugin(s)");
    expect(existsSync(stage)).toBe(false);
  });

  // config project is the person's own choice, so it is done while work is
  // open; the line says which work stops until the plugin is on again.
  test("config project turning off a plugin open work needs is done and says which work stops", () => {
    const proj = join(tmp, "strand-config-project");
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: proj,
      pluginBuilt,
    });
    const config = (...args: string[]) => spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc.ts"), "config", ...args], {
      cwd: proj,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: ".claude" },
    });
    // The composed fixture was copied with no config run, so nothing records
    // its files yet; one forced refresh from the same release records them, as
    // an install would.
    const recorded = config("--from", join(REPO_ROOT, "dist", "claude"), "--force", "--yes");
    expect(recorded.status, `${recorded.stdout}${recorded.stderr}`).toBe(0);
    seedActiveWorkflow(proj, "test-pro-validation");
    const result = config("project", "--plugins", "aidlc", "--yes");
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout).toContain(
      "default/strand-probe-deadbeef needs the test-pro plugin, which is now off, so it continues once it is on again.",
    );
    expect(result.stdout).not.toContain("carries on");
    // Nothing was recorded before, so --reset (every plugin on) is the undo.
    expect(result.stdout).toContain("config project --reset --yes");
    expect(JSON.parse(readFileSync(harnessPath(proj), "utf-8")).plugins).toEqual(["aidlc"]);
    // What the plugin merged into core stages is out, as with plugin select.
    const buildAndTest = readFileSync(join(proj, ".claude", "aidlc-common", "stages", "construction", "build-and-test.md"), "utf-8");
    expect(buildAndTest).not.toContain("<!-- plugin:test-pro:");
    expect(buildAndTest).not.toContain("test-pro-regression-suite");
    expect(existsSync(join(proj, ".claude", "tools", "data", "plugin-contrib-test-pro.json"))).toBe(false);
  });

  // The order a person meets: config installs and records the project, the
  // plugin composes at a session start, then config project turns it off.
  // What it merged into core stages and personas goes, as with plugin select,
  // with no line beyond the change and its undo; the undo brings it back at
  // the next session start.
  for (const harness of ["claude", "codex"] as const) {
    test(`${harness}: config project turning a plugin off takes out what it merged, and its undo brings that back at the next session start`, () => {
      const leaf = harness === "claude" ? ".claude" : ".codex";
      const proj = join(tmp, `config-off-${harness}`);
      const built = harness === "claude"
        ? pluginBuilt
        : buildPluginProjection(PLUGIN, harness, join(tmp, "plugin", harness));
      const release = join(REPO_ROOT, "dist", harness);
      mkdirSync(proj, { recursive: true });
      const env = { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_HARNESS_DIR: leaf };
      const run = (tool: string, args: string[]) => spawnSync(BUN, [tool, ...args], {
        cwd: proj,
        encoding: "utf-8",
        timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
        env,
      });
      const config = (...args: string[]) => run(join(proj, leaf, "tools", "aidlc.ts"), ["config", ...args]);
      const installed = run(join(release, leaf, "tools", "aidlc.ts"), [
        "config", "--from", release, "--harness", typedHarnessName(harness), "--project-dir", proj, "--yes",
      ]);
      expect(installed.status, `${installed.stdout}${installed.stderr}`).toBe(0);
      composePluginFixture({ plugin: PLUGIN, harness, projectDir: proj, pluginBuilt: built, copyInstall: false });

      const stage = join(proj, leaf, "aidlc-common", "stages", "construction", "build-and-test.md");
      const persona = join(proj, leaf, "agents", "aidlc-quality-agent.md");
      const twin = join(proj, leaf, "agents", "aidlc-quality-agent.toml");
      const sidecar = join(proj, leaf, "tools", "data", "plugin-contrib-test-pro.json");
      const merged = [stage, persona, ...(harness === "codex" ? [twin] : [])];
      const composed = merged.map((path) => readFileSync(path, "utf-8"));
      const composedSidecar = readFileSync(sidecar, "utf-8");
      for (const text of composed) expect(text).toContain("<!-- plugin:test-pro:");
      // test-pro's rules ride the same turn-off, in the team's rule files.
      const ruleFiles = ["team.md", "phases/inception.md"].map((rel) => join(proj, "aidlc", "spaces", "default", "memory", rel));
      const composedRules = ruleFiles.map((path) => readFileSync(path, "utf-8"));
      for (const text of composedRules) expect(text).toContain("## Rules from the test-pro plugin");
      // And so does its template, a whole file in the space's memory/templates/.
      const template = join(proj, "aidlc", "spaces", "default", "memory", "templates", "test-pro-integration-test-plan.md");
      const composedTemplate = readFileSync(template, "utf-8");
      expect(composedTemplate).toContain("## Branch Coverage");

      const off = config("project", "--plugins", "aidlc", "--yes");
      expect(off.status, `${off.stdout}${off.stderr}`).toBe(0);
      expect(off.stdout).toContain("config project --reset --yes");
      expect(off.stdout).not.toContain("Stripped");
      for (const path of merged) expect(readFileSync(path, "utf-8")).not.toContain("<!-- plugin:test-pro:");
      expect(readFileSync(stage, "utf-8")).not.toContain("test-pro-regression-suite");
      expect(existsSync(sidecar)).toBe(false);
      for (const path of ruleFiles) expect(readFileSync(path, "utf-8")).not.toContain("## Rules from the test-pro plugin");
      expect(existsSync(template)).toBe(false);
      const nodes = JSON.parse(readFileSync(join(proj, leaf, "tools", "data", "stage-graph.json"), "utf-8")) as GraphStage[];
      const bat = nodes.find((s) => s.slug === "build-and-test");
      expect(bat?.produces).not.toContain("test-pro-regression-suite");
      expect(bat?.sensors ?? []).not.toContain("coverage-threshold");

      const undo = config("project", "--reset", "--yes");
      expect(undo.status, `${undo.stdout}${undo.stderr}`).toBe(0);
      composePluginFixture({ plugin: PLUGIN, harness, projectDir: proj, pluginBuilt: built, copyInstall: false });
      expect(merged.map((path) => readFileSync(path, "utf-8"))).toEqual(composed);
      expect(readFileSync(sidecar, "utf-8")).toBe(composedSidecar);
      expect(ruleFiles.map((path) => readFileSync(path, "utf-8"))).toEqual(composedRules);
      expect(readFileSync(template, "utf-8")).toBe(composedTemplate);
    });
  }

  test("doctor flags a selection that already strands an active workflow", () => {
    const proj = join(tmp, "strand-doctor");
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: proj,
      pluginBuilt,
    });
    seedActiveWorkflow(proj, "test-pro-validation");
    // Simulate a pre-guard selection: write it directly, then recompile the
    // surfaces the way select-plugins would have.
    const harness = JSON.parse(readFileSync(harnessPath(proj), "utf-8"));
    harness.plugins = ["aidlc"];
    writeFileSync(harnessPath(proj), `${JSON.stringify(harness, null, 2)}\n`);
    const doctor = runUtility(proj, ["doctor"]);
    const out = `${doctor.stdout ?? ""}${doctor.stderr ?? ""}`;
    expect(out).toContain("Plugin selection vs active workflows: 1 stranded dependency(ies)");
    expect(out).toContain('scope "test-pro-validation" owned by plugin "test-pro"');
  });

  test("select-plugins skips runner regeneration when the harness skills dir is absent", () => {
    const noSkillsProj = join(tmp, "no-skills");
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: noSkillsProj,
      pluginBuilt,
    });

    const agentsSkill = join(noSkillsProj, ".agents", "skills", "aidlc", "SKILL.md");
    mkdirSync(dirname(agentsSkill), { recursive: true });
    cpSync(join(noSkillsProj, ".claude", "skills", "aidlc", "SKILL.md"), agentsSkill);
    cpSync(join(noSkillsProj, ".claude", "skills", "aidlc", "tables.md"), join(dirname(agentsSkill), "tables.md"));
    rmSync(join(noSkillsProj, ".claude", "skills"), { recursive: true, force: true });

    const result = runUtility(noSkillsProj, ["select-plugins", "test-pro"]);
    expect(result.status).toBe(0);
    expect(result.stdout).toContain("note: runner regeneration skipped:");
    expect(result.stdout).toContain(join(noSkillsProj, ".claude", "skills"));
    expect(result.stdout).toContain("Enabled plugins: test-pro");
    expect(existsSync(join(noSkillsProj, ".claude", "skills"))).toBe(false);
  });

  test("late-step failure rolls back harness, graph, and grid then regenerates restored selection", () => {
    const proj = join(tmp, "late-selection-failure");
    copyClaudeInstall(proj);
    composeTestPro(proj, pluginBuilt);
    const selected = runUtility(proj, ["select-plugins", "aidlc"]);
    expect(selected.status, selected.stdout + selected.stderr).toBe(0);
    const beforeHarness = readFileSync(harnessPath(proj), "utf-8");
    const beforeGraph = readFileSync(graphPath(proj), "utf-8");
    const beforeGrid = readFileSync(gridPath(proj), "utf-8");

    const blocker = join(proj, ".claude", "skills", "test-pro-integration");
    rmSync(blocker, { recursive: true, force: true });
    writeFileSync(blocker, "not a directory\n", "utf-8");

    const result = runUtility(proj, ["select-plugins", "aidlc,test-pro"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("plugin select failed");
    expect(readFileSync(harnessPath(proj), "utf-8")).toBe(beforeHarness);
    expect(readFileSync(graphPath(proj), "utf-8")).toBe(beforeGraph);
    expect(readFileSync(gridPath(proj), "utf-8")).toBe(beforeGrid);
  });

  test("shared transaction fault restores every selection surface and cleans staging", () => {
    const proj = join(tmp, "selection-transaction-fault");
    copyClaudeInstall(proj);
    composeTestPro(proj, pluginBuilt);
    const before = surfaceSnapshot(join(proj, ".claude"));

    const result = runUtility(
      proj,
      ["select-plugins", "aidlc"],
      { AIDLC_PLUGIN_SELECT_FAIL_AFTER: "1" },
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("injected transaction failure after operation 1");
    expect(surfaceSnapshot(join(proj, ".claude"))).toEqual(before);
    expect(existsSync(join(proj, ".aidlc-transaction.lock"))).toBe(false);
    expect(readdirSync(proj).some((entry) => entry.startsWith(".aidlc-txn-"))).toBe(false);
    expect(result.stdout).not.toContain("Enabled plugins:");
  });

  test("audit append failure rolls the committed selection surfaces back", () => {
    const proj = join(tmp, "selection-audit-fault");
    copyClaudeInstall(proj);
    composeTestPro(proj, pluginBuilt);
    const intentDir = seedActiveWorkflow(proj, "feature");
    writeFileSync(join(intentDir, "audit"), "not a directory\n");
    const before = surfaceSnapshot(join(proj, ".claude"));

    const result = runUtility(proj, ["select-plugins", "aidlc"]);
    expect(result.status).not.toBe(0);
    expect(surfaceSnapshot(join(proj, ".claude"))).toEqual(before);
    expect(result.stdout).not.toContain("Enabled plugins:");
  });

  test("closure guard names the disabled producer plugin, producer, artifact, and consumer", () => {
    const closureProj = join(tmp, "closure");
    copyHarnessInstall("claude", closureProj);
    const stageDir = join(closureProj, ".claude", "aidlc-common", "stages", "construction");
    const scopeDir = join(closureProj, ".claude", "scopes");
    mkdirSync(stageDir, { recursive: true });
    mkdirSync(scopeDir, { recursive: true });
    writeFileSync(
      join(stageDir, "guard-core-consumer.md"),
      [
        "---",
        "slug: guard-core-consumer",
        "plugin: guard",
        "phase: construction",
        "execution: ALWAYS",
        "condition: always",
        "lead_agent: aidlc-developer-agent",
        "support_agents: []",
        "mode: inline",
        "produces:",
        "  - guard-output",
        "consumes:",
        "  - artifact: intent-statement",
        "    required: true",
        "requires_stage: []",
        "scopes:",
        "  - guard-validation",
        "inputs: x",
        "outputs: y",
        "---",
        "",
        "# Guard core consumer",
        "",
      ].join("\n"),
      "utf-8",
    );
    writeFileSync(
      join(scopeDir, "guard-validation.md"),
      [
        "---",
        "name: guard-validation",
        "plugin: guard",
        "depth: Minimal",
        "keywords: []",
        "description: Guard validation",
        "runner: true",
        "---",
        "",
        "# guard-validation",
        "",
      ].join("\n"),
      "utf-8",
    );

    const result = runUtility(closureProj, ["select-plugins", "guard"]);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Plugin selection closure failed");
    expect(result.stderr).toContain("guard-core-consumer");
    expect(result.stderr).toContain("intent-statement");
    expect(result.stderr).toContain("intent-capture");
    expect(result.stderr).toContain("aidlc");
  });

  test("composed scopes survive plugin selection with intact grid and runner", () => {
    const composedProj = join(tmp, "composed");
    composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: composedProj,
      pluginBuilt,
    });

    const scopeName = "custom-composed";
    const scopeDir = join(composedProj, ".claude", "scopes");
    mkdirSync(scopeDir, { recursive: true });
    writeFileSync(
      join(scopeDir, "aidlc-custom-composed.md"),
      [
        "---",
        `name: ${scopeName}`,
        "depth: Composed",
        "keywords: []",
        "runner: true",
        "---",
        "",
        "# custom-composed",
        "",
      ].join("\n"),
      "utf-8",
    );

    const seededGrid = grid(composedProj);
    const seededStages = { ...seededGrid.feature.stages };
    const seededEntry = { stages: seededStages };
    const seededEntryJson = JSON.stringify(seededEntry);
    seededGrid[scopeName] = seededEntry;
    writeSortedGrid(composedProj, seededGrid);

    const firstExecute = Object.entries(seededStages).find(
      ([slug, value]) =>
        value === "EXECUTE" &&
        !["workspace-scaffold", "workspace-detection", "state-init"].includes(slug),
    )?.[0];
    expect(firstExecute).toBe("intent-capture");

    const selectedPluginOnly = runUtility(composedProj, ["select-plugins", "test-pro"]);
    expect(selectedPluginOnly.status).toBe(0);
    expect(grid(composedProj)[scopeName].stages).toEqual(seededStages);
    expect(JSON.stringify(grid(composedProj)[scopeName])).toBe(seededEntryJson);
    expect(existsSync(join(composedProj, ".claude", "skills", "aidlc-custom-composed", "SKILL.md"))).toBe(true);

    const selectedBoth = runUtility(composedProj, ["select-plugins", "aidlc,test-pro"]);
    expect(selectedBoth.status, selectedBoth.stderr).toBe(0);
    expect(JSON.stringify(grid(composedProj)[scopeName])).toBe(seededEntryJson);

    const init = runUtility(composedProj, ["intent-create", "--scope", scopeName, "--project-dir", composedProj]);
    expect(init.status).toBe(0);

    const next = runOrchestrate(composedProj, ["--scope", scopeName]);
    expect(next.status).toBe(0);
    expect(next.stdout).not.toContain("Unknown scope");
    const directive = JSON.parse(next.stdout.trim());
    expect(directive.kind).toBe("run-stage");
    expect(directive.stage).toBe(firstExecute);
  });

  test("a plan without the regression suite's producer keeps the full suite and says what it runs without", () => {
    const proj = composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: join(tmp, "when-producer-in-plan"),
      pluginBuilt,
    }).projectDir;
    expect(grid(proj)["test-pro-validation"].stages["build-and-test"]).toBe("SKIP");
    expect(grid(proj)["test-pro-validation"].stages["test-pro-full-suite"]).toBe("EXECUTE");
    const missingLine =
      "test-pro-full-suite will run without test-pro-regression-suite, because nothing in this plan builds it.";
    recordHumanTurn(proj);

    const validation = runOrchestrate(proj, ["--scope", "test-pro-validation", "probe the suite"]);
    expect(validation.status, validation.stderr).toBe(0);
    expect(JSON.parse(validation.stdout.trim()).narration).toContain(missingLine);

    const enterprise = runOrchestrate(proj, ["--scope", "enterprise", "probe the suite"]);
    expect(enterprise.status, enterprise.stderr).toBe(0);
    expect(JSON.parse(enterprise.stdout.trim()).narration).not.toContain("will run without");
  });

  test("a plugin's plan runs the same stages when its compiled grid cannot be read", () => {
    const proj = composePluginFixture({
      plugin: PLUGIN,
      harness: "claude",
      projectDir: join(tmp, "grid-out-of-reach"),
      pluginBuilt,
    }).projectDir;
    const read = spawnSync(BUN, [
      "--eval",
      `import { loadScopeMapping } from ${JSON.stringify(join(proj, ".claude", "tools", "aidlc-lib.ts"))}; console.log(JSON.stringify(loadScopeMapping()));`,
    ], {
      cwd: proj,
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_RUNTIME_CASE_TIMEOUT_MS),
      env: {
        ...process.env,
        CLAUDE_PROJECT_DIR: proj,
        AIDLC_HARNESS_DIR: ".claude",
        AIDLC_SCOPE_GRID: join(proj, "missing-scope-grid.json"),
      },
    });
    expect(read.status, read.stderr).toBe(0);
    const derived = JSON.parse(read.stdout) as ReturnType<typeof grid>;
    const compiled = grid(proj);
    expect(compiled["test-pro-validation"].stages["state-init"]).toBe("EXECUTE");
    for (const plan of ["test-pro-validation", "enterprise"]) {
      expect(derived[plan].stages, plan).toEqual(compiled[plan].stages);
    }
  });
});
