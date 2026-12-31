// covers: function:planChangesBetween, function:planWithChanges,
// function:splitSlugList, function:composedPlanLabel, function:PLAN_NAME_PATTERN,
// function:savedScopeNameRefusal,
// function:firstPlannedStageOfPhase, function:customPlanBase, function:customPlanStart, function:matchedPlanStart,
// function:composedPlanDepth,
// function:guardPolicyAtLeast,
// function:composerScoresPath, function:openComposerScores, function:takeComposerScores,
// function:approvedComposerPlan, function:planApprovalCreationAsked,
// function:saveComposedScope, function:writeCompiledGraphLocked,
// function:delegatedLifecycleCommand,
// subcommand:aidlc-graph:validate-grid, subcommand:aidlc-utility:intent-create,
// subcommand:aidlc-utility:scope-save, subcommand:aidlc-utility:recompose,
// subcommand:aidlc-utility:scope-change, subcommand:aidlc-utility:status
//
// t351 - a composed plan belongs to the piece of work it was approved for. A
// custom plan runs on the stock scope the validator names (`base_scope`) with
// its own stage changes (`plan_changes`); creation writes those changes as the
// state file's EXECUTE/SKIP suffixes and a `Plan` line, and no scope file is
// written, so composing never grows the scope library. The person keeps a plan
// they like with `scope save --name <name>` (later, "save this plan as
// quick-fix"), or at the gate ("Approve and save as scope") through the
// creation's `--save-as <name>`, which runs the same save; it writes the work's
// plan as a durable scope record and projects it. Approved stage changes
// and settings land in one recompose write, so a mixed approval is never left
// half-applied, and next checks every depth, test-strategy, and stage value it
// echoes into a command. The plan the composer validated keeps its scores on
// its first audit entry, and no other plan or work picks them up (#2575). The
// stage changes that plan's approval creates are the ones the validator kept
// for its request (a list typed on Approve that is not theirs creates nothing
// until the plan's own approval the step names runs), and so is the project
// type it was validated for when the person typed none. A custom plan approved
// with its list also runs at the depth, settings and Guard Policy the gate
// showed, filled where the command left them out.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { delegatedLifecycleCommand } from "../../core/hooks/aidlc-state-transition-guard.ts";
import { customPlanBase, customPlanStart, nearestStockScopes, scopeSettingsOf } from "../../core/tools/aidlc-graph.ts";
import { grantGuardPolicyAtCreation, recordCeremoniesAtCreation, recordPlanApprovalCreationGrant } from "../../core/tools/aidlc-guard-switch.ts";
import {
  auditFilePath,
  composedPlanLabel,
  PLAN_NAME_PATTERN,
  firstInScopeStageOfPhase,
  firstPlannedStageOfPhase,
  guardPolicyAtLeast,
  loadScopeMapping,
  planChangesBetween,
  planWithChanges,
  MESSAGE_SLOT,
  personsWordsText,
  scopeGuardPolicyDefault,
  splitSlugList,
} from "../../core/tools/aidlc-lib.ts";
import { listMessages } from "../../core/tools/aidlc-message-store.ts";
import {
  AIDLC_SRC,
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  removeWorkspaceRecord,
  runOrchestrateNext,
  seedAidlcMemory,
  seedStateFile,
  seededRecordDir,
  setupIntegrationProject,
  withEnvAndFreshCaches,
} from "../harness/fixtures.ts";
import { readConductorSurface } from "../harness/conductor-skill.ts";

const BUN = process.execPath;
const REPO_ROOT = join(import.meta.dir, "..", "..");
const GRAPH_TOOL = join(AIDLC_SRC, "tools", "aidlc-graph.ts");
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const UTIL = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const POLICY_ENV = {
  AIDLC_HARNESS_DIR: ".claude",
  AIDLC_SCOPE_MAPPING: undefined,
  AIDLC_SCOPE_GRID: join(AIDLC_SRC, "tools", "data", "scope-grid.json"),
  AIDLC_STAGE_GRAPH: join(AIDLC_SRC, "tools", "data", "stage-graph.json"),
  AIDLC_SCOPES_DIR: join(REPO_ROOT, "core", "scopes"),
};
const STOCK_ON = { sensors: "on", learnings: "on", summary_confirmation: "on", plan_approval: "on", collaborators: "off", review_cap: "adversarial" } as const;
// bugfix plus a design pass, without shipping: the shape the tests compose.
const ADD = "functional-design";
const SKIP = "deployment-pipeline,deployment-execution";
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) cleanupTestProject(tempDirs.pop()!);
});

function stockGrid(scope: string): Record<string, "EXECUTE" | "SKIP"> {
  return withEnvAndFreshCaches(POLICY_ENV, () => ({ ...loadScopeMapping()[scope].stages }));
}

function composedGrid(): Record<string, "EXECUTE" | "SKIP"> {
  const grid = stockGrid("bugfix");
  grid[ADD] = "EXECUTE";
  for (const slug of SKIP.split(",")) grid[slug] = "SKIP";
  return grid;
}

function installedProject(): string {
  const proj = setupIntegrationProject({ noAidlcDocs: true, stripEnvScope: true });
  tempDirs.push(proj);
  return proj;
}

/** Run one of the project's OWN tools, with no fixture seams leaking in, so
 *  writes and reads follow the real resolution ladder into this project. */
function runTool(
  proj: string, tool: string, args: string[], extra: Record<string, string> = {},
): { status: number; out: string } {
  const env: Record<string, string | undefined> = { ...process.env, ...extra, CLAUDE_PROJECT_DIR: proj };
  delete env.AIDLC_SCOPE_MAPPING;
  delete env.AIDLC_SCOPE_GRID;
  delete env.AIDLC_SCOPES_DIR;
  delete env.AIDLC_COMPOSED_SCOPES_DIR;
  delete env.AIDLC_STAGE_GRAPH;
  const res = spawnSync(BUN, [join(proj, ".claude", "tools", tool), ...args, "--project-dir", proj], {
    encoding: "utf-8",
    env: env as Record<string, string>,
  });
  return { status: res.status ?? -1, out: `${res.stdout ?? ""}${res.stderr ?? ""}` };
}

function createComposed(proj: string, extra: string[] = []): { status: number; out: string } {
  return runTool(proj, "aidlc-utility.ts", [
    "intent-create", "--scope", "bugfix", "--add", ADD, "--skip", SKIP,
    "--arguments=fix the flaky date parser", "--label", "date parser", ...extra,
  ]);
}

function activeRecord(proj: string): string {
  const intents = join(proj, "aidlc", "spaces", "default", "intents");
  return join(intents, readFileSync(join(intents, "active-intent"), "utf-8").trim());
}

const stateOf = (proj: string): string => readFileSync(join(activeRecord(proj), "aidlc-state.md"), "utf-8");

function auditOf(proj: string): string {
  const dir = join(activeRecord(proj), "audit");
  return readdirSync(dir).map((file) => readFileSync(join(dir, file), "utf-8")).join("\n");
}

const scopeFiles = (proj: string): string[] =>
  readdirSync(join(proj, ".claude", "scopes")).filter((file) => file.endsWith(".md")).sort();

const savedRecords = (proj: string): string[] =>
  existsSync(join(proj, "aidlc", "scopes")) ? readdirSync(join(proj, "aidlc", "scopes")).sort() : [];

function suffixOf(state: string, slug: string): string | undefined {
  return new RegExp(`^- \\[.\\] ${slug} \u2014 (EXECUTE|SKIP)`, "m").exec(state)?.[1];
}

/** A named command, word for word, from `engine` on. */
function engine(command: string): string[] {
  const words = (command.match(/'[^']*'|\S+/g) ?? []).map((word) => word.replace(/^'(.*)'$/, "$1"));
  return words.slice(words.indexOf("engine"));
}

function nextDirective(proj: string, args: string[]): { kind: string; message: string } {
  const res = runOrchestrateNext(ORCH, proj, args, { cwd: proj, env: process.env });
  const line = res.out.split("\n").find((entry) => entry.trim().startsWith("{"));
  const parsed = JSON.parse(line ?? "{}") as { kind?: unknown; message?: unknown; reason?: unknown };
  return { kind: String(parsed.kind), message: String(parsed.message ?? parsed.reason ?? "") };
}

describe("t351 (1) a plan is its scope's grid with its own stage changes", () => {
  test("planChangesBetween names the changes in graph order", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      expect(planChangesBetween(stockGrid("bugfix"), composedGrid())).toEqual({
        skip: ["deployment-pipeline", "deployment-execution"],
        add: [ADD],
      });
      expect(planChangesBetween(stockGrid("bugfix"), stockGrid("bugfix"))).toEqual({ skip: [], add: [] });
    });
  });

  test("planWithChanges applies the changes and refuses a slip, never a silent no-op", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      const ok = planWithChanges("bugfix", { skip: splitSlugList(SKIP), add: [ADD] });
      expect(ok.errors).toEqual([]);
      expect(ok.stages).toEqual(composedGrid());
      const refuse = (skip: string[], add: string[]) => planWithChanges("bugfix", { skip, add }).errors;
      expect(refuse(["nope"], [])).toEqual(['--skip names "nope", which is not a stage.']);
      expect(refuse(["workspace-detection"], [])).toEqual([
        '--skip names "workspace-detection", an initialization stage; those always run.',
      ]);
      expect(refuse(["market-research"], [])).toEqual(['--skip names "market-research", which scope bugfix already skips.']);
      expect(refuse([], ["code-generation"])).toEqual(['--add names "code-generation", which scope bugfix already runs.']);
      expect(refuse([ADD], [ADD])).toEqual([`"${ADD}" is named by both --skip and --add.`]);
      expect(planWithChanges("no-such-scope", { skip: [], add: [] }).errors).toEqual(['Unknown scope: "no-such-scope".']);
    });
    expect(splitSlugList(" a, ,b ")).toEqual(["a", "b"]);
    expect(splitSlugList(undefined)).toEqual([]);
    // Named as the gate showed it, never after the scope it runs on.
    expect(composedPlanLabel("date-parser-fix")).toBe("date-parser-fix");
    expect(composedPlanLabel()).toBe("tailored plan");
    expect(composedPlanLabel("Not A Name")).toBe("tailored plan");
    expect(PLAN_NAME_PATTERN.test("date-parser-fix")).toBe(true);
    for (const bad of ["Date", "-lead", "a b", "a;b", "x".repeat(64)]) expect(PLAN_NAME_PATTERN.test(bad), bad).toBe(false);
  });

  test("the plan's first Construction stage is its skeleton gate", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      const lines = Object.entries(composedGrid()).map(([slug, action]) => `- [ ] ${slug} \u2014 ${action}`).join("\n");
      const plan = `- **Plan**: ${composedPlanLabel("bugfix")}\n${lines}`;
      expect(firstInScopeStageOfPhase("construction", "bugfix")?.slug).toBe("code-generation");
      expect(firstPlannedStageOfPhase("construction", "bugfix", plan)?.slug).toBe(ADD);
      // Any other workflow keeps its scope's anchor, whatever its suffixes say.
      expect(firstPlannedStageOfPhase("construction", "bugfix", lines)?.slug).toBe("code-generation");
      expect(firstPlannedStageOfPhase("construction", "bugfix", null)?.slug).toBe("code-generation");
    });
  });
});

describe("t351 (2) the validator names the stock scope a custom plan runs on", () => {
  // A base adds nothing the gate does not show: no walking-skeleton checkpoint,
  // no test strategy other than the plan's depth (tests follow that depth).
  const addsNothing = (scope: string, depth = "standard"): boolean => {
    const def = loadScopeMapping()[scope];
    return def.skeleton !== true && (def.testStrategy === undefined || def.testStrategy.toLowerCase() === depth);
  };

  test("a new project's plan runs on a scope meant for new work when one fits", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      const grid = composedGrid();
      const nearest = [
        { scope: "security-patch", diff: 1, differs: [] },
        { scope: "bugfix", diff: 2, differs: [] },
        { scope: "express", diff: 3, differs: [] },
      ];
      // A new kiosk app is not labelled a security patch or a bug fix.
      expect(customPlanBase(grid, "off", nearest, "minimal", "greenfield")).toEqual({
        scope: "express",
        changes: planChangesBetween(stockGrid("express"), grid),
      });
      // Existing code, or no type given, keeps the nearest.
      expect(customPlanBase(grid, "off", nearest, "minimal", "brownfield")).toMatchObject({ scope: "security-patch" });
      expect(customPlanBase(grid, "off", nearest, "minimal")).toMatchObject({ scope: "security-patch" });
      // With only scopes for existing code to choose from, the nearest still serves.
      expect(customPlanBase(grid, "off", nearest.slice(0, 2), "minimal", "greenfield")).toMatchObject({ scope: "security-patch" });
      // The stock scopes for existing code say so in their own frontmatter.
      const existing = Object.entries(loadScopeMapping()).filter(([, def]) => def.existingCode === true).map(([name]) => name);
      expect(existing.sort()).toEqual(["bugfix", "refactor", "security-patch"]);
    });
  });

  test("a scope a team adds for existing code is passed over for a new project too", () => {
    const scopes = mkdtempSync(join(tmpdir(), "aidlc-t351-scopes-"));
    tempDirs.push(scopes);
    cpSync(join(REPO_ROOT, "core", "scopes"), scopes, { recursive: true });
    const bugfix = readFileSync(join(scopes, "aidlc-bugfix.md"), "utf-8");
    expect(bugfix).toContain("existing_code: true");
    writeFileSync(join(scopes, "aidlc-hotfix.md"), bugfix.replace("name: bugfix", "name: hotfix"));
    const grid = composedGrid();
    withEnvAndFreshCaches({ ...POLICY_ENV, AIDLC_SCOPES_DIR: scopes }, () => {
      expect(loadScopeMapping().hotfix?.existingCode).toBe(true);
      const nearest = [
        { scope: "hotfix", diff: 1, differs: [] },
        { scope: "express", diff: 3, differs: [] },
      ];
      expect(customPlanBase(grid, "off", nearest, "minimal", "greenfield")).toMatchObject({ scope: "express" });
      expect(customPlanBase(grid, "off", nearest, "minimal", "brownfield")).toMatchObject({ scope: "hotfix" });
    });
  });

  test("customPlanBase picks the nearest scope whose Guard Policy default is the plan's or lower", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      const grid = composedGrid();
      const nearest = nearestStockScopes(grid);
      const relaxed = nearest.find((entry) => guardPolicyAtLeast("relaxed", scopeGuardPolicyDefault(entry.scope)) && addsNothing(entry.scope))!.scope;
      expect(customPlanBase(grid, "relaxed", nearest, "standard")).toEqual({
        scope: relaxed,
        changes: planChangesBetween(stockGrid(relaxed), grid),
      });
      // No stock scope defaults to relaxed, so creation raises an off base to it.
      expect(scopeGuardPolicyDefault(relaxed)).toBe("off");
      const base = customPlanBase(grid, "relaxed", nearest, "standard");
      if ("changes" in base) expect(planWithChanges(base.scope, base.changes).stages).toEqual(grid);
      // Creation can always apply strict, so a strict plan takes the nearest of the rest.
      expect(customPlanBase(grid, "strict", nearest, "standard")).toMatchObject({ scope: nearest.find((entry) => addsNothing(entry.scope))!.scope });
      // An off plan runs on the nearest off scope that adds nothing.
      const offScope = nearest.find((entry) => scopeGuardPolicyDefault(entry.scope) === "off" && addsNothing(entry.scope))!.scope;
      const off = customPlanBase(grid, "off", nearest, "standard");
      expect(off).toMatchObject({ scope: offScope });
      if ("changes" in off) expect(off.changes).toEqual(planChangesBetween(stockGrid(offScope), grid));
      // A lowering no stock scope carries has no base.
      expect(customPlanBase(grid, "off", nearest.filter((entry) => entry.scope === "enterprise"), "standard")).toEqual({
        error:
          "No stock scope here defaults Guard Policy to off or lower without a walking skeleton or a test strategy other than the plan's depth, " +
          "so a plan for this piece of work cannot carry it. Propose strict, or a value at or above such a stock scope's default.",
      });
      expect(customPlanBase({ ...grid, "workspace-detection": "SKIP" }, "relaxed", nearest, "standard")).toEqual({
        error: "A plan cannot skip initialization stages (workspace-detection); they always run.",
      });
    });
  });

  test("a custom plan never runs on a base with a walking skeleton or another test strategy", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      // feature runs a walking skeleton; workshop holds tests at Minimal on a
      // Standard depth. A plan one stage away from either still runs on a base
      // that adds neither, with the same stages.
      for (const near of ["feature", "workshop"]) {
        expect(addsNothing(near)).toBe(false);
        const grid = { ...stockGrid(near), "feedback-optimization": "SKIP" } as Record<string, "EXECUTE" | "SKIP">;
        const nearest = nearestStockScopes(grid);
        // Guard Policy alone would pick it.
        expect(nearest.find((entry) => guardPolicyAtLeast("relaxed", scopeGuardPolicyDefault(entry.scope)))!.scope).toBe(near);
        const base = customPlanBase(grid, "relaxed", nearest, "standard");
        if (!("changes" in base)) throw new Error(base.error);
        expect(base.scope).not.toBe(near);
        expect(addsNothing(base.scope)).toBe(true);
        expect(guardPolicyAtLeast("relaxed", scopeGuardPolicyDefault(base.scope))).toBe(true);
        expect(planWithChanges(base.scope, base.changes).stages).toEqual(grid);
      }
    });
  });

  test("a base's own test strategy counts only when it is the plan's depth", () => {
    // A scope (a plugin's, say) may state the strategy its depth gives. It
    // serves a plan at that depth, even as the only candidate, and no other.
    const proj = createTestProject();
    tempDirs.push(proj);
    const scopes = join(proj, "scopes");
    cpSync(join(REPO_ROOT, "core", "scopes"), scopes, { recursive: true });
    const classic = join(scopes, "aidlc-classic.md");
    writeFileSync(classic, readFileSync(classic, "utf-8").replace("depth: Standard\n", "depth: Standard\ntestStrategy: Standard\n"));
    withEnvAndFreshCaches({ ...POLICY_ENV, AIDLC_SCOPES_DIR: scopes }, () => {
      expect(loadScopeMapping().classic.testStrategy).toBe("Standard");
      const grid = { ...loadScopeMapping().classic.stages, "feedback-optimization": "EXECUTE" } as Record<string, "EXECUTE" | "SKIP">;
      const nearest = nearestStockScopes(grid);
      expect(nearest.find((entry) => guardPolicyAtLeast("relaxed", scopeGuardPolicyDefault(entry.scope)))!.scope).toBe("classic");
      expect(customPlanBase(grid, "relaxed", nearest, "standard")).toMatchObject({ scope: "classic" });
      const only = nearest.filter((entry) => entry.scope === "classic");
      expect(customPlanBase(grid, "relaxed", only, "standard")).toMatchObject({ scope: "classic" });
      // At another depth its strategy would override the plan's, so it is passed over.
      const minimal = customPlanBase(grid, "relaxed", nearest, "minimal");
      if (!("changes" in minimal)) throw new Error(minimal.error);
      expect(minimal.scope).not.toBe("classic");
      expect(loadScopeMapping()[minimal.scope].testStrategy).toBeUndefined();
      expect(customPlanBase(grid, "relaxed", only, "minimal")).toHaveProperty("error");
    });
  });

  test("validate-grid --custom echoes the base, the stage changes, and settings against the base", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    const proposal = join(proj, "proposal.json");
    writeFileSync(proposal, JSON.stringify({ stages: composedGrid(), scopeSettings: STOCK_ON, guardPolicy: "relaxed", depth: "Standard" }));
    const run = spawnSync(BUN, [GRAPH_TOOL, "validate-grid", "--proposal", proposal, "--custom", "--project-dir", proj], {
      encoding: "utf-8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
    });
    expect(run.status, run.stdout + run.stderr).toBe(0);
    const echoed = JSON.parse(run.stdout);
    const base = withEnvAndFreshCaches(POLICY_ENV, () => customPlanBase(composedGrid(), "relaxed", nearestStockScopes(composedGrid()), "standard"));
    if (!("scope" in base)) throw new Error("no base");
    expect(echoed).toMatchObject({ valid: true, routing: "custom", base_scope: base.scope, plan_changes: base.changes });
    // The settings are measured against the base: full reviews on a base that
    // caps them at advisory is a change for this piece of work.
    const baseSettings = withEnvAndFreshCaches(POLICY_ENV, () => scopeSettingsOf(base.scope)!);
    // Plan approval on over a base that builds without asking is a change too.
    expect(echoed.creation_settings).toEqual({
      ...(baseSettings.plan_approval === "on" ? {} : { plan_approval: "on" }),
      ...(baseSettings.review_cap === "adversarial" ? {} : { review: "adversarial" }),
    });
    // The plan's own depth rides to creation when its base runs another one.
    const baseDepth = withEnvAndFreshCaches(POLICY_ENV, () => loadScopeMapping()[base.scope].depth.toLowerCase());
    expect(echoed.creation_depth).toBe(baseDepth === "standard" ? undefined : "standard");
    // A custom proposal without its depth has not been routed.
    writeFileSync(proposal, JSON.stringify({ stages: composedGrid(), scopeSettings: STOCK_ON, guardPolicy: "relaxed" }));
    const bare = spawnSync(BUN, [GRAPH_TOOL, "validate-grid", "--proposal", proposal, "--custom", "--project-dir", proj], {
      encoding: "utf-8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
    });
    expect(bare.status).toBe(1);
    expect(JSON.parse(bare.stdout).errors).toContain(
      "A custom proposal must carry its depth: a depth member of minimal, standard, or comprehensive.",
    );
    expect(JSON.parse(bare.stdout).routing).toBeUndefined();
  });

  test("an approved relaxed custom plan is created at relaxed on its off base, with no typed switch", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    const proposal = join(proj, "proposal.json");
    writeFileSync(proposal, JSON.stringify({ stages: composedGrid(), scopeSettings: STOCK_ON, guardPolicy: "relaxed", depth: "Standard" }));
    const validated = spawnSync(BUN, [GRAPH_TOOL, "validate-grid", "--proposal", proposal, "--custom", "--project-dir", proj], {
      encoding: "utf-8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
    });
    expect(validated.status, validated.stdout + validated.stderr).toBe(0);
    const echoed = JSON.parse(validated.stdout) as { base_scope: string; plan_changes: { skip: string[]; add: string[] } };
    expect(withEnvAndFreshCaches(POLICY_ENV, () => scopeGuardPolicyDefault(echoed.base_scope))).toBe("off");
    // What the conductor runs on approval, naming the message the person
    // approved in. The presence bypass is off, so a lowering would be refused.
    const session = "01995000-7a11-7000-8000-000000000351";
    const env = {
      ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0", AIDLC_UNATTENDED: "0",
      AIDLC_SESSION_OVERRIDE: session,
    };
    const approved = spawnSync(BUN, [join(AIDLC_SRC, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
      cwd: proj, encoding: "utf-8", env,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, cwd: proj, prompt: "Approve" }),
    });
    expect(approved.status, approved.stderr).toBe(0);
    const [message] = listMessages(proj);
    expect(message && personsWordsText(message.text)).toBe("Approve");
    const args = [
      "intent-create", "--scope", echoed.base_scope, "--guard-policy", "relaxed", "--arguments", "x", "--label", "relaxed-plan",
      "--message", message.id,
    ];
    if (echoed.plan_changes.skip.length > 0) args.push("--skip", echoed.plan_changes.skip.join(","));
    if (echoed.plan_changes.add.length > 0) args.push("--add", echoed.plan_changes.add.join(","));
    const created = spawnSync(BUN, [UTIL, ...args, "--project-dir", proj], { encoding: "utf-8", env });
    expect(created.status, created.stdout + created.stderr).toBe(0);
    const intents = join(proj, "aidlc", "spaces", "default", "intents");
    const record = readFileSync(join(intents, "active-intent"), "utf-8").trim();
    expect(readFileSync(join(intents, record, "aidlc-state.md"), "utf-8")).toContain("- **Guard Policy**: relaxed (set by you)");
  });
});

describe("t351 (3) creating a composed plan writes it to the work's state, not a scope file", () => {
  test("the stages, dirs, audit, and Plan line follow the plan", () => {
    const proj = installedProject();
    const before = scopeFiles(proj);
    const created = createComposed(proj, ["--plan-name", "date-parser-fix"]);
    expect(created.status, created.out).toBe(0);
    expect(created.out).toContain("Plan: date-parser-fix, for this piece of work only (no scope file written)");
    const state = stateOf(proj);
    expect(state).toContain("- **Scope**: bugfix");
    expect(state).toContain("- **Plan**: date-parser-fix\n");
    expect(suffixOf(state, ADD)).toBe("EXECUTE");
    expect(suffixOf(state, "deployment-pipeline")).toBe("SKIP");
    expect(suffixOf(state, "deployment-execution")).toBe("SKIP");
    expect(state).toContain("- **Operation**: Skipped");
    expect(existsSync(join(activeRecord(proj), "operation"))).toBe(false);
    expect(existsSync(join(activeRecord(proj), "construction"))).toBe(true);
    const audit = auditOf(proj);
    expect(audit).toContain("**Plan**: date-parser-fix");
    expect(audit).toContain("**Stages skipped**: deployment-pipeline, deployment-execution");
    expect(audit).toContain(`**Stages added**: ${ADD}`);
    expect(audit).toContain("**Reason**: this plan excludes operation");
    expect(scopeFiles(proj)).toEqual(before);
    expect(savedRecords(proj)).toEqual([]);
    const status = runTool(proj, "aidlc-utility.ts", ["status"]);
    expect(status.out).toContain("Plan:           date-parser-fix (this piece of work only)");
    expect(status.out).not.toContain("based on bugfix");
  });

  test("without a name the plan reads as tailored, and a name with other characters is refused before anything is created", () => {
    const proj = installedProject();
    const created = createComposed(proj);
    expect(created.status, created.out).toBe(0);
    expect(created.out).toContain("Plan: tailored plan, for this piece of work only (no scope file written)");
    expect(stateOf(proj)).toContain("- **Plan**: tailored plan\n");
    const other = installedProject();
    const refused = createComposed(other, ["--plan-name", "$(touch pwned)"]);
    expect(refused.status).not.toBe(0);
    expect(refused.out).toContain("--plan-name takes lowercase letters, digits and hyphens");
    expect(existsSync(join(other, "pwned"))).toBe(false);
  });

  test("a refused plan creates nothing", () => {
    const proj = installedProject();
    for (const args of [["--skip", "market-research"], ["--add", "nope"], ["--skip", "state-init"], ["--add", ADD, "--skip", ADD]]) {
      const res = runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix", ...args, "--arguments=x", "--label", "x"]);
      expect(res.status, args.join(" ")).not.toBe(0);
      expect(res.out, args.join(" ")).toContain("intent-create refused:");
    }
    // An inherited property name is not a level word.
    for (const [flag, value, message] of [["--depth", "constructor", "Unknown depth"], ["--test-strategy", "__proto__", "Unknown test strategy"]]) {
      const res = runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix", flag, value, "--arguments=x", "--label", "x"]);
      expect(res.status, `${flag} ${value}`).not.toBe(0);
      expect(res.out, `${flag} ${value}`).toContain(message);
    }
    expect(existsSync(join(proj, "aidlc", "spaces", "default", "intents"))).toBe(false);
  });

  test("a scope change replaces the plan and drops its Plan line", () => {
    const proj = installedProject();
    expect(createComposed(proj).status).toBe(0);
    const changed = runTool(proj, "aidlc-utility.ts", ["scope-change", "--scope", "feature"]);
    expect(changed.status, changed.out).toBe(0);
    expect(stateOf(proj)).not.toContain("- **Plan**:");
  });
});

describe("t351 (4) next carries the plan's typed changes and checks every echoed value", () => {
  test("the creation command carries --skip and --add, and the preview counts the plan", () => {
    const proj = installedProject();
    const d = nextDirective(proj, ["--scope", "bugfix", "--add", ADD, "--skip", SKIP, "--", "fix the parser"]);
    expect(d.kind).toBe("print");
    expect(d.message).toContain(`--skip ${SKIP} --add ${ADD}`);
    // The preview counts the stages after Initialization (phase 0), which every plan runs.
    const previewed = Number(/\((\d+) stages?, /.exec(d.message)?.[1]);
    expect(createComposed(proj).status).toBe(0);
    const executed = (/^- \*\*Stages to Execute\*\*: (.+)$/m.exec(stateOf(proj))?.[1] ?? "")
      .split(",").map((n) => n.trim()).filter(Boolean);
    expect(previewed).toBeGreaterThan(0);
    expect(previewed).toBe(executed.filter((n) => !n.startsWith("0.")).length);
    // Each executed stage is named the way the Stages to Skip row names it.
    for (const entry of executed) expect(entry).toMatch(/^\d+\.\d+ \([a-z0-9-]+\)$/);
  });

  test("an empty --skip or --add list changes nothing, and the plan is still created", () => {
    const proj = installedProject();
    const forms: Array<[string[], string]> = [
      [["--skip", "", "--add", "intent-capture"], "--add intent-capture"],
      [["--skip", "--add", "intent-capture"], "--add intent-capture"],
      [["--add", "intent-capture", "--skip"], "--add intent-capture"],
      [["--skip", "deployment-pipeline", "--add", ""], "--skip deployment-pipeline"],
      [["--skip", "deployment-pipeline", "--add"], "--skip deployment-pipeline"],
    ];
    for (const [lists, carried] of forms) {
      const d = nextDirective(proj, ["--scope", "express", ...lists, "--", "fix the parser"]);
      expect(d.kind, lists.join(" ")).toBe("print");
      const creation = [...d.message.matchAll(/`([^`]*)`/g)].map((m) => m[1]).find((span) => span.includes("--scope express"));
      expect(creation, d.message).toContain(carried);
      expect(creation, d.message).not.toContain(carried.startsWith("--add") ? "--skip" : "--add");
    }
  });

  test("a --skip or --add naming no stage, with no other list naming one, is refused as before and starts nothing", () => {
    const proj = installedProject();
    expect(runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix"]).status).toBe(0);
    const forms: Array<[string[], string]> = [
      [["--skip"], "--skip requires <stage,...>."],
      [["--skip", ""], `--skip requires stage slugs; "" is not a stage.`],
      [["--add"], "--add requires <stage,...>."],
      [["--skip", "", "--add", ""], `--skip requires stage slugs; "" is not a stage.`],
    ];
    for (const [lists, message] of forms) {
      const d = nextDirective(proj, lists);
      expect(d.kind, lists.join(" ")).toBe("error");
      expect(d.message).toBe(message);
    }
  });

  test("hostile depth, test-strategy, and stage values never reach a command", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    removeWorkspaceRecord(proj);
    const hostile = ["minimal;touch /tmp/t351-pwn", "$(touch /tmp/t351-pwn)", "standard --scope express", "Minimal`id`", "constructor", "__proto__"];
    for (const flag of ["--depth", "--test-strategy"]) {
      for (const value of hostile) {
        const d = nextDirective(proj, ["--scope", "bugfix", flag, value, "--", "x"]);
        // A value this engine's table does not hold is a reading step
        // (t-three-ways-to-read-a-line). What this case exists for: their value
        // is never a command, and it never runs.
        expect(d.kind, `${flag} ${value}`).toBe("print");
        expect(d.message, `${flag} ${value}`).toContain("minimal|standard|comprehensive");
        expect(d.message, `${flag} ${value}`).toContain(JSON.stringify(value));
        for (const span of [...d.message.matchAll(/`([^`]*)`/g)].map((m) => m[1])) {
          const quoted = span.includes(`-- '`);
          expect(quoted || !span.includes(value), `${flag} ${value}: ${span}`).toBe(true);
        }
      }
    }
    for (const flag of ["--skip", "--add"]) {
      const d = nextDirective(proj, ["--scope", "bugfix", flag, "x;touch /tmp/t351-pwn", "--", "x"]);
      expect(d.kind).toBe("error");
      expect(d.message).toBe(`${flag} requires stage slugs; "x;touch /tmp/t351-pwn" is not a stage.`);
    }
    expect(nextDirective(proj, ["--scope", "bugfix", "--depth", "Standard", "--", "x"]).message).toContain("--depth standard");
    expect(existsSync("/tmp/t351-pwn")).toBe(false);
  });

  test("a running workflow's named stage changes apply at once, with the undo named", () => {
    const proj = installedProject();
    expect(runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", "feature"]).status).toBe(0);
    // The person named the stage: no compose gate re-asks it.
    const d = nextDirective(proj, ["--skip", "team-formation"]);
    expect(d.kind).toBe("print");
    expect(d.message).not.toContain("next compose");
    const command = /`([^`]*engine recompose [^`]*)`/.exec(d.message)?.[1] ?? "";
    expect(command.endsWith("engine recompose --skip team-formation --reason 'the person asked to skip it'"), d.message).toBe(true);
    // The undo holds while the stage is still ahead (t-skip-undo-window).
    expect(d.message).toContain('"Skipped Team Formation. You can undo that until the work moves past it."');
    expect(d.message).toContain("If they later ask to undo it, run `");
    expect(d.message.endsWith("recompose --add team-formation`."), d.message).toBe(true);
    // The one line is all the person hears: recompose's counts stay out of the reply.
    expect(d.message).toContain("do not show its output");
    expect(d.message).not.toContain("print its output verbatim");
    const words = command.split(" ");
    const applied = runTool(proj, "aidlc.ts", [
      ...words.slice(words.indexOf("engine"), words.indexOf("--reason")), "--reason", "the person asked to skip it",
    ]);
    expect(applied.status, applied.out).toBe(0);
    expect(applied.out).toContain("1 skipped (team-formation)");
    expect(stateOf(proj)).toContain("- [ ] team-formation \u2014 SKIP");
    // Asking again changes nothing, so nothing is sent and no undo is named.
    const again = nextDirective(proj, ["--skip", "team-formation"]);
    expect(again.kind).toBe("print");
    expect(again.message).not.toContain("engine recompose");
    expect(again.message).toContain('"Team Formation is already skipped. The plan is unchanged."');

    // A setting typed with it runs first, so neither request is dropped.
    const both = nextDirective(proj, ["--add", "team-formation", "--depth", "minimal"]);
    expect(both.kind).toBe("print");
    const setting = both.message.indexOf("config set depth minimal");
    expect(setting, both.message).toBeGreaterThan(-1);
    expect(setting).toBeLessThan(both.message.indexOf("engine recompose --add team-formation"));
    expect(both.message).toContain("You can undo that any time.");
    expect(both.message.endsWith("recompose --skip team-formation --reason 'the person asked to skip it'`."), both.message)
      .toBe(true);
    // The setting's own line is still shown; recompose's counts are not.
    expect(both.message).toMatch(/config set depth minimal[^`]*` and print its output verbatim, then run `[^`]*engine recompose --add team-formation` to change this workflow's remaining stages as the person asked, and do not show its output/);

    const combined = nextDirective(proj, ["compose", "--skip", "team-formation", "trim it"]);
    expect(combined.kind).toBe("error");
    expect(combined.message).toContain("Cannot combine --skip or --add");
    expect(combined.message).not.toContain("at creation");
  });

  // A live run on Claude Code: on a bugfix plan, "add the CI pipeline stage to
  // the plan", then "actually, undo that". The undo the add's step named
  // carried no reason, so recompose's strict check refused it (Deployment
  // Pipeline needs what CI Pipeline makes) right after the person read "You
  // can undo that any time".
  test("an added stage's undo, run as named, goes through when a later stage needs what it makes", () => {
    const proj = installedProject();
    expect(runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix"]).status).toBe(0);
    expect(suffixOf(stateOf(proj), "ci-pipeline")).toBe("SKIP");
    const d = nextDirective(proj, ["--add", "ci-pipeline"]);
    expect(d.kind).toBe("print");
    expect(d.message).toContain('"Added CI Pipeline. You can undo that any time."');
    const add = runTool(proj, "aidlc.ts", engine(/Run `([^`]*engine recompose [^`]*)`/.exec(d.message)?.[1] ?? ""));
    expect(add.status, add.out).toBe(0);
    expect(suffixOf(stateOf(proj), "ci-pipeline")).toBe("EXECUTE");
    const undo = runTool(proj, "aidlc.ts", engine(/If they later ask to undo it, run `([^`]*)`/.exec(d.message)?.[1] ?? ""));
    expect(undo.status, undo.out).toBe(0);
    expect(suffixOf(stateOf(proj), "ci-pipeline")).toBe("SKIP");
    expect(auditOf(proj)).toContain("**Reason**: the person asked to skip it");
  });

  // A live run on Claude Code: on a bugfix plan, "skip the Deployment Pipeline
  // stage", then "actually, undo that". The undo the skip's step named carried
  // no reason, so recompose's strict check refused to put the stage back
  // (bugfix leaves out the stages that make its inputs) right after the person
  // read "You can undo that any time".
  test("a skipped stage's undo, run as named, goes through when it needs what the plan leaves out", () => {
    const proj = installedProject();
    expect(runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix"]).status).toBe(0);
    expect(suffixOf(stateOf(proj), "deployment-pipeline")).toBe("EXECUTE");
    const d = nextDirective(proj, ["--skip", "deployment-pipeline"]);
    expect(d.kind).toBe("print");
    // On bugfix, Deployment Execution is the one later stage that reads what Deployment Pipeline makes.
    expect(d.message).toContain('"Skipped Deployment Pipeline. You can undo that until the work moves past it. ' +
      "Deployment Execution normally uses the documents from Deployment Pipeline, so it'll work from what's there instead.\"");
    const skip = runTool(proj, "aidlc.ts", engine(/Run `([^`]*engine recompose [^`]*)`/.exec(d.message)?.[1] ?? ""));
    expect(skip.status, skip.out).toBe(0);
    expect(suffixOf(stateOf(proj), "deployment-pipeline")).toBe("SKIP");
    const undo = runTool(proj, "aidlc.ts", engine(/If they later ask to undo it, run `([^`]*)`/.exec(d.message)?.[1] ?? ""));
    expect(undo.status, undo.out).toBe(0);
    expect(suffixOf(stateOf(proj), "deployment-pipeline")).toBe("EXECUTE");
  });

  // The same put back in the person's own words, a later message or a new
  // chat ("put Deployment Pipeline back"), reaches a fresh `next --add`, not the
  // undo line; it goes through as the undo does, whether the stage was skipped
  // later or at the plan pick, and for a stage the person had added.
  test("a stage this work skipped, put back in the person's own words, goes through", () => {
    const putBack = (proj: string, slug: string): void => {
      const step = nextDirective(proj, ["--add", slug]);
      const command = /Run `([^`]*engine recompose [^`]*)`/.exec(step.message)?.[1] ?? "";
      expect(command.endsWith(`engine recompose --add ${slug}`), step.message).toBe(true);
      const back = runTool(proj, "aidlc.ts", engine(command));
      expect(back.status, back.out).toBe(0);
      expect(suffixOf(stateOf(proj), slug)).toBe("EXECUTE");
    };
    const skipNamed = (proj: string, slug: string): void => {
      const step = nextDirective(proj, ["--skip", slug]);
      const skip = runTool(proj, "aidlc.ts", engine(/Run `([^`]*engine recompose [^`]*)`/.exec(step.message)?.[1] ?? ""));
      expect(skip.status, skip.out).toBe(0);
      expect(suffixOf(stateOf(proj), slug)).toBe("SKIP");
    };
    const later = installedProject();
    expect(runTool(later, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix"]).status).toBe(0);
    skipNamed(later, "deployment-pipeline");
    putBack(later, "deployment-pipeline");
    const atPick = installedProject();
    expect(runTool(atPick, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix", "--skip", "deployment-pipeline"]).status)
      .toBe(0);
    expect(suffixOf(stateOf(atPick), "deployment-pipeline")).toBe("SKIP");
    putBack(atPick, "deployment-pipeline");
    // A stage the scope leaves out, added at the pick and then skipped: the
    // work's own record, not the scope's plan, says it was skipped here.
    const added = installedProject();
    expect(runTool(added, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix", "--add", "observability-setup"]).status)
      .toBe(0);
    skipNamed(added, "observability-setup");
    putBack(added, "observability-setup");
  });

  // A stage the work never skipped is checked as before, alone or beside a put
  // back: an add whose inputs the plan leaves out is refused for that stage.
  test("a stage the work never skipped is still checked, alone or beside a put back", () => {
    const proj = installedProject();
    expect(runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix"]).status).toBe(0);
    const own = /Run `([^`]*engine recompose [^`]*)`/.exec(nextDirective(proj, ["--add", "observability-setup"]).message)?.[1] ?? "";
    expect(own.endsWith("engine recompose --add observability-setup"), own).toBe(true);
    const add = runTool(proj, "aidlc.ts", engine(own));
    expect(add.status).not.toBe(0);
    expect(add.out).toContain("Recompose rejected by the strict validator");
    expect(suffixOf(stateOf(proj), "observability-setup")).toBe("SKIP");
    const d = nextDirective(proj, ["--skip", "deployment-pipeline"]);
    expect(runTool(proj, "aidlc.ts", engine(/Run `([^`]*engine recompose [^`]*)`/.exec(d.message)?.[1] ?? "")).status).toBe(0);
    const both = /Run `([^`]*engine recompose [^`]*)`/.exec(nextDirective(proj, ["--add", "deployment-pipeline,observability-setup"]).message)?.[1] ?? "";
    const mixed = runTool(proj, "aidlc.ts", engine(both));
    expect(mixed.status).not.toBe(0);
    expect(mixed.out).toContain('Stage \\"observability-setup\\" requires');
    expect(mixed.out).not.toContain('Stage \\"deployment-pipeline\\" requires');
    expect(suffixOf(stateOf(proj), "deployment-pipeline")).toBe("SKIP");
  });

  // A live run on Claude Code: "approve build and test. and skip the deployment
  // steps". The approval started Deployment Pipeline in the same second, so
  // recompose refused the skip ("its checkbox is not pending") and named a jump
  // to the other stage the person had asked to skip; the agent asked again. A
  // stage the person asks to skip is skipped where it stands, through the
  // report that routes forward, and the work goes on.
  test("a stage the person asks to skip after it has started is skipped, and the work goes on", () => {
    const proj = setupIntegrationProject({ withState: "state-operation.md", stripEnvScope: true });
    tempDirs.push(proj);
    const statePath = join(seededRecordDir(proj), "aidlc-state.md");
    // The live shape: the two deployment stages are the last ones on the plan.
    let state = readFileSync(statePath, "utf-8").replace("- **Next Stage**: environment-provisioning", "- **Next Stage**: deployment-execution");
    for (const slug of ["environment-provisioning", "observability-setup", "incident-response", "performance-validation", "feedback-optimization"]) {
      state = state.replace(`- [ ] ${slug} \u2014 EXECUTE`, `- [ ] ${slug} \u2014 SKIP`);
    }
    writeFileSync(statePath, state);
    expect(state).toContain("- [-] deployment-pipeline");
    const d = nextDirective(proj, ["--skip", "deployment-pipeline,deployment-execution"]);
    expect(d.kind).toBe("print");
    const commands = [...d.message.matchAll(/`([^`]*\.ts [^`]*)`/g)].map((m) => m[1]);
    const recompose = commands.find((c) => c.includes("engine recompose")) ?? "";
    expect(recompose.endsWith("engine recompose --skip deployment-execution --reason 'the person asked to skip it'"), d.message).toBe(true);
    const report = commands.find((c) => c.includes("report --stage deployment-pipeline --result skipped")) ?? "";
    expect(report, d.message).toContain("--reason 'the person asked to skip it'");
    expect(d.message).toContain('"Skipped Deployment Pipeline and Deployment Execution.');
    // The way back is a plain fact naming the command, never "type this"
    // (tests/unit/t-offers-are-plain-questions.test.ts).
    expect(d.message).toContain(
      "Either one can still be run on its own with `/aidlc --stage deployment-pipeline --single` or " +
        "`/aidlc --stage deployment-execution --single`.",
    );
    expect(d.message).not.toContain("<stage>");
    expect(d.message).not.toMatch(/[Tt]ype `\/aidlc/);
    expect(d.message).toMatch(/re-run `next`/);
    expect(d.message).not.toContain("Then stop.");
    expect(d.message).not.toContain("jump");
    const words = recompose.split(" ");
    const applied = runTool(proj, "aidlc.ts", [
      ...words.slice(words.indexOf("engine"), words.indexOf("--reason")), "--reason", "the person asked to skip it",
    ]);
    expect(applied.status, applied.out).toBe(0);
    const skipped = runTool(proj, "aidlc-orchestrate.ts", [
      "report", "--stage", "deployment-pipeline", "--result", "skipped", "--reason", "the person asked to skip it",
    ]);
    expect(skipped.status, skipped.out).toBe(0);
    const after = readFileSync(statePath, "utf-8");
    expect(after).toContain("- [S] deployment-pipeline");
    expect(after).toContain("- [ ] deployment-execution \u2014 SKIP");
    // Nothing is left on the plan, so the work is finished.
    expect(after).toContain("- **Status**: Completed");
  });

  // The other order, seen on Codex: "approve, and skip deployment" at the Build
  // and Test gate. The skip's step ended the turn, so the approval in the same
  // message was never recorded and the person approved twice. At an open gate
  // the step hands the agent the gate's report for the answer their message
  // gave, and the work goes on from the changed plan.
  test("a skip typed at an open gate hands the agent the gate's answer to record, then the work goes on", () => {
    const proj = setupIntegrationProject({ withState: "state-operation.md", stripEnvScope: true });
    tempDirs.push(proj);
    const statePath = join(seededRecordDir(proj), "aidlc-state.md");
    writeFileSync(statePath, readFileSync(statePath, "utf-8")
      .replace("- [x] build-and-test", "- [?] build-and-test")
      .replace("- [x] ci-pipeline", "- [ ] ci-pipeline")
      .replace("- [-] deployment-pipeline", "- [ ] deployment-pipeline")
      .replace("- **Lifecycle Phase**: OPERATION", "- **Lifecycle Phase**: CONSTRUCTION")
      .replace("- **Current Stage**: deployment-pipeline", "- **Current Stage**: build-and-test")
      .replace("- **Next Stage**: environment-provisioning", "- **Next Stage**: ci-pipeline"));
    const d = nextDirective(proj, ["--skip", "deployment-pipeline,deployment-execution"]);
    expect(d.kind).toBe("print");
    expect(d.message).toContain("engine recompose --skip deployment-pipeline,deployment-execution --reason 'the person asked to skip it'`");
    expect(d.message).toContain(
      '"Skipped Deployment Pipeline and Deployment Execution. You can undo that until the work moves past Deployment Pipeline. ' +
        "Environment Provisioning and Feedback & Optimization normally use the documents from Deployment Pipeline and Deployment " +
        "Execution, so they'll work from what's there instead.\"",
    );
    expect(d.message).toContain("the open Build and Test question");
    expect(d.message).toContain("report --stage build-and-test --result approved --user-input Approve");
    expect(d.message).toContain("re-run `next`");
    expect(d.message).toContain("otherwise stop");
    expect(d.message).not.toContain("Then stop.");
  });

  // Work the person paused stays paused: the line already asks whether to pick
  // it back up, so skipping the stage it stands on must not also tell the agent
  // to carry on with the work they stopped.
  test("a skip over parked work says it is still paused and does not carry on", () => {
    const proj = setupIntegrationProject({ withState: "state-operation.md", stripEnvScope: true });
    tempDirs.push(proj);
    const statePath = join(seededRecordDir(proj), "aidlc-state.md");
    writeFileSync(statePath, `${readFileSync(statePath, "utf-8")}- **Parked**: 2026-10-11T00:00:00Z\n- **Parked At Stage**: deployment-pipeline\n`);
    const d = nextDirective(proj, ["--skip", "deployment-pipeline,deployment-execution"]);
    expect(d.kind).toBe("print");
    expect(d.message).toContain("Your work is still paused. Do you want to pick it back up now?");
    expect(d.message).not.toContain("re-run `next` to carry on with the work");
    // The way back to the work is the person's yes, which the agent is told to
    // wait for; the report that skips the started stage is still named.
    expect(d.message).toContain("report --stage deployment-pipeline --result skipped");
    expect(d.message).toContain("next --resume");
  });
});

describe("t351 (5) scope save keeps a work's plan as a reusable scope", () => {
  test("the saved scope is the running plan, with its settings, and resolves at once", () => {
    const proj = installedProject();
    // bugfix asks no learnings question; this work turns it on, and the saved scope keeps that.
    expect(createComposed(proj, ["--learnings", "on", "--review", "none", "--depth", "standard"]).status).toBe(0);
    expect(stateOf(proj)).toContain("- **Depth**: Standard");
    const stateBefore = stateOf(proj);
    const saved = runTool(proj, "aidlc-utility.ts", ["scope-save", "--name", "quick-fix", "--keywords", "parser-fix"]);
    expect(saved.status, saved.out).toBe(0);
    expect(saved.out).toContain("Saved as scope quick-fix (");
    expect(saved.out).toContain("sensors on, learnings on, summary confirmation off, reviews none).");
    expect(saved.out).toContain('Next time: /aidlc --scope quick-fix "<what to build>"');
    expect(stateOf(proj)).toBe(stateBefore);
    const record = readFileSync(join(proj, "aidlc", "scopes", "quick-fix.md"), "utf-8");
    for (const line of ["name: quick-fix", "depth: Standard", "guard_policy: off", "learnings: on", "summary_confirmation: off", "review_cap: none", "  - parser-fix"]) {
      expect(record, line).toContain(line);
    }
    expect(scopeFiles(proj)).toContain("aidlc-quick-fix.md");
    const grid = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "scope-grid.json"), "utf-8")) as Record<
      string,
      { stages: Record<string, string> }
    >;
    const stages = grid["quick-fix"].stages;
    expect(stages[ADD]).toBe("EXECUTE");
    expect(stages["deployment-pipeline"]).toBe("SKIP");
    // The count is the stages the saved plan runs after Initialization, the
    // count its plan offer gives on existing code.
    const graph = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "stage-graph.json"), "utf-8")) as Array<{
      slug: string;
      phase: string;
    }>;
    const runs = graph.filter((stage) => stage.phase !== "initialization" && stages[stage.slug] === "EXECUTE").length;
    expect(saved.out).toContain(`Saved as scope quick-fix (${runs} stages, `);
    expect(record).toContain(`scope: ${runs} stages.`);
    // The empty project scanned greenfield, which skips reverse-engineering for
    // this run only; the saved scope keeps it for the next project.
    expect(suffixOf(stateBefore, "reverse-engineering")).toBe("SKIP");
    expect(stages["reverse-engineering"]).toBe("EXECUTE");
    expect(auditOf(proj)).toContain("**Saved as**: quick-fix");
    const again = runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", "quick-fix", "--arguments=another fix", "--label", "another fix"]);
    expect(again.status, again.out).toBe(0);
    expect(suffixOf(stateOf(proj), ADD)).toBe("EXECUTE");
    expect(stateOf(proj)).not.toContain("- **Plan**:");
  });

  test("a taken or malformed name, a hint that is not one word, or an unknown flag writes nothing", () => {
    const proj = installedProject();
    expect(createComposed(proj).status).toBe(0);
    const refused = (args: string[], message: string) => {
      const res = runTool(proj, "aidlc-utility.ts", ["scope-save", ...args]);
      expect(res.status, args.join(" ")).not.toBe(0);
      // Refusals print one JSON error line.
      expect(String((JSON.parse(res.out) as { error?: unknown }).error), args.join(" ")).toContain(message);
    };
    refused(["--name", "bugfix"], "A scope named bugfix already exists. Pick another name.");
    refused(["--name", "Quick_Fix"], '"Quick_Fix" cannot name a scope');
    refused(["--name", "-quick"], '"-quick" cannot name a scope');
    refused(["--name", `a${"b".repeat(40)}`], "cannot name a scope");
    refused(["--name", "quick-fix", "--keywords", "semi;colon"], '"semi;colon" cannot be a keyword');
    refused(["--name", "quick-fix", "--keywords", "two words"], '"two words" cannot be a keyword');
    refused(["--name", "quick-fix", "--scope", "bugfix"], "scope-save does not accept --scope.");
    expect(savedRecords(proj)).toEqual([]);
    expect(runTool(proj, "aidlc-utility.ts", ["scope-save", "--name", "quick-fix", "--keywords", "parser-fix"]).status).toBe(0);
    refused(["--name", "quick-fix"], "A scope named quick-fix already exists.");
    expect(savedRecords(proj)).toEqual(["quick-fix.md"]);
  });

  // Nothing picks a plan by a hint: the plan proposal lists every plan's hints
  // for the agent to weigh. So a hint another plan has is saved as asked, and
  // the person is told once that it names both.
  test("a hint another plan already has is saved, with one line saying both plans have it", () => {
    const proj = installedProject();
    expect(createComposed(proj).status).toBe(0);
    const saved = runTool(proj, "aidlc-utility.ts", ["scope-save", "--name", "quick-fix", "--keywords", "bug,parser-fix"]);
    expect(saved.status, saved.out).toBe(0);
    expect(saved.out).toContain("Saved as scope quick-fix (");
    expect(saved.out).toContain('The hint "bug" is also bugfix\'s; the plan proposal lists it under both.');
    expect(saved.out).not.toContain('The hint "parser-fix"');
    const record = readFileSync(join(proj, "aidlc", "scopes", "quick-fix.md"), "utf-8");
    expect(record).toContain("  - bug");
    expect(record).toContain("  - parser-fix");
    // The next plan saved with the first one's hint names that plan, checked under the lock.
    const other = runTool(proj, "aidlc-utility.ts", ["scope-save", "--name", "other-fix", "--keywords", "parser-fix"]);
    expect(other.status, other.out).toBe(0);
    expect(other.out).toContain('The hint "parser-fix" is also quick-fix\'s; the plan proposal lists it under both.');
    expect(savedRecords(proj)).toEqual(["other-fix.md", "quick-fix.md"]);
    // Doctor says it as a note, not a failure.
    const doctor = runTool(proj, "aidlc-utility.ts", ["doctor", "--verbose"]);
    expect(doctor.out).toMatch(/warn {2}Keyword overlap: 2 shared hints/);
    expect(doctor.out).not.toMatch(/fail {2}Keyword overlap/);
  });

  test("a failed audit undoes the save, so the same name works on retry", () => {
    const proj = installedProject();
    expect(createComposed(proj).status).toBe(0);
    const shards = readdirSync(join(activeRecord(proj), "audit"));
    expect(shards.length).toBe(1);
    const shard = join(activeRecord(proj), "audit", shards[0]);
    const kept = readFileSync(shard, "utf-8");
    // A directory where the audit file belongs: the save compiles, then its
    // audit append fails.
    rmSync(shard);
    mkdirSync(shard);
    const failed = runTool(proj, "aidlc-utility.ts", ["scope-save", "--name", "quick-fix"]);
    expect(failed.status).not.toBe(0);
    expect(failed.out).toContain("Cannot save the scope:");
    expect(savedRecords(proj)).toEqual([]);
    expect(scopeFiles(proj)).not.toContain("aidlc-quick-fix.md");
    const grid = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "scope-grid.json"), "utf-8")) as object;
    expect(Object.hasOwn(grid, "quick-fix")).toBe(false);
    rmSync(shard, { recursive: true });
    writeFileSync(shard, kept);
    const retried = runTool(proj, "aidlc-utility.ts", ["scope-save", "--name", "quick-fix"]);
    expect(retried.status, retried.out).toBe(0);
    expect(savedRecords(proj)).toEqual(["quick-fix.md"]);
  });

  test("only the main session saves a scope", () => {
    for (const command of [
      "bun .claude/tools/aidlc.ts engine scope save --name quick-fix",
      "bun .claude/tools/aidlc-utility.ts scope-save --name quick-fix",
    ]) {
      expect(delegatedLifecycleCommand(command), command).not.toBeNull();
    }
  });
});

// "Approve and save as scope" at the gate: the creation command the engine
// names for that pick saves the plan, so the save never waits on a second
// command after the work has started.
describe("t351 (5b) the creation for Approve and save as scope saves the plan", () => {
  test("next carries --save-as onto the creation command, and a name scope save refuses is refused first", () => {
    const proj = installedProject();
    const d = nextDirective(proj, ["--scope", "bugfix", "--add", ADD, "--skip", SKIP, "--plan-name", "quick-fix", "--save-as", "quick-fix", "--", "fix the parser"]);
    expect(d.kind).toBe("print");
    const creation = [...d.message.matchAll(/`([^`]*)`/g)].map((m) => m[1]).find((span) => span.includes("intent create"));
    expect(creation, d.message).toContain("--plan-name quick-fix --save-as quick-fix");
    for (const name of ["1fix", "Quick_Fix", "$(touch /tmp/t351-pwn)", `a${"b".repeat(40)}`]) {
      const refused = nextDirective(proj, ["--scope", "bugfix", "--save-as", name, "--", "fix the parser"]);
      expect(refused.kind, name).toBe("error");
      expect(refused.message, name).toContain(`"${name}" cannot name a scope`);
    }
    expect(existsSync("/tmp/t351-pwn")).toBe(false);
  });

  test("the creation saves the new work's plan and says so once", () => {
    const proj = installedProject();
    const created = createComposed(proj, ["--plan-name", "quick-fix", "--save-as", "quick-fix"]);
    expect(created.status, created.out).toBe(0);
    expect(created.out).toContain("Intent created: ");
    expect(created.out).toContain("Plan: quick-fix\n");
    expect(created.out).not.toContain("no scope file written");
    expect(created.out.split("Saved as scope quick-fix (").length).toBe(2);
    expect(created.out).toContain('Next time: /aidlc --scope quick-fix "<what to build>"');
    expect(stateOf(proj)).toContain("- **Plan**: quick-fix\n");
    expect(savedRecords(proj)).toEqual(["quick-fix.md"]);
    expect(scopeFiles(proj)).toContain("aidlc-quick-fix.md");
    const grid = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "scope-grid.json"), "utf-8")) as Record<
      string,
      { stages: Record<string, string> }
    >;
    expect(grid["quick-fix"].stages[ADD]).toBe("EXECUTE");
    expect(grid["quick-fix"].stages["deployment-pipeline"]).toBe("SKIP");
    expect(readFileSync(join(proj, "aidlc", "scopes", "quick-fix.md"), "utf-8")).toContain("keywords: []");
    expect(auditOf(proj)).toContain("**Saved as**: quick-fix");
  });

  test("a taken or malformed name creates nothing", () => {
    const proj = installedProject();
    for (const [name, message] of [
      ["bugfix", "A scope named bugfix already exists. Pick another name."],
      ["Quick_Fix", '"Quick_Fix" cannot name a scope'],
    ]) {
      const refused = createComposed(proj, ["--save-as", name]);
      expect(refused.status, name).not.toBe(0);
      // Refusals print one JSON error line.
      expect(String((JSON.parse(refused.out) as { error?: unknown }).error), name).toContain(message);
    }
    expect(existsSync(join(proj, "aidlc", "spaces", "default", "intents"))).toBe(false);
    expect(savedRecords(proj)).toEqual([]);
  });

  test("beside work in another space, the plan saved is the one just created", () => {
    const proj = installedProject();
    expect(runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix", "--arguments=other work", "--label", "other work"]).status).toBe(0);
    expect(runTool(proj, "aidlc-utility.ts", ["space-create", "foo"]).status).toBe(0);
    expect(runTool(proj, "aidlc-utility.ts", ["space", "default"]).status).toBe(0);
    const created = createComposed(proj, ["--space", "foo", "--save-as", "quick-fix"]);
    expect(created.status, created.out).toBe(0);
    const record = readFileSync(join(proj, "aidlc", "scopes", "quick-fix.md"), "utf-8");
    const fooRecord = readFileSync(join(proj, "aidlc", "spaces", "foo", "intents", "active-intent"), "utf-8").trim();
    expect(record).toContain(`description: Plan saved from ${fooRecord}, based on bugfix`);
    const grid = JSON.parse(readFileSync(join(proj, ".claude", "tools", "data", "scope-grid.json"), "utf-8")) as Record<
      string,
      { stages: Record<string, string> }
    >;
    expect(grid["quick-fix"].stages[ADD]).toBe("EXECUTE");
  });
});

describe("t351 (6) approved stage changes and settings land in one recompose write", () => {
  function running(): { proj: string; statePath: string } {
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
    return { proj, statePath: join(seededRecordDir(proj), "aidlc-state.md") };
  }
  const recompose = (proj: string, args: string[], env: Record<string, string> = {}) =>
    spawnSync(BUN, [UTIL, "recompose", ...args, "--project-dir", proj], {
      encoding: "utf-8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, ...env },
    });

  test("Approve all flips the stage and applies the settings together", () => {
    const { proj, statePath } = running();
    const res = recompose(proj, ["--skip", "team-formation", "--sensors", "off", "--review", "none"]);
    expect(res.status, res.stdout + res.stderr).toBe(0);
    expect(res.stdout).toContain("Recomposed: 1 skipped (team-formation)");
    expect(res.stdout).toContain("Sensors changed:");
    const state = readFileSync(statePath, "utf-8");
    expect(suffixOf(state, "team-formation")).toBe("SKIP");
    // A command applied it, not the person's typed switch.
    expect(state).toContain("- **Sensors**: off (set by a command)");
    expect(state).toContain("- **Review Override**: none");
    const audit = readdirSync(join(seededRecordDir(proj), "audit"))
      .map((file) => readFileSync(join(seededRecordDir(proj), "audit", file), "utf-8"))
      .join("\n");
    const order = ["RECOMPOSED", "REVIEW_CLASS_CHANGED", "CEREMONY_SET"].map((event) => audit.indexOf(`**Event**: ${event}`));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect(order[0]).toBeLessThan(Math.min(order[1], order[2]));
  });

  test("a failed audit changes nothing and records nothing", () => {
    const { proj, statePath } = running();
    const before = readFileSync(statePath, "utf-8");
    const shard = auditFilePath(proj);
    rmSync(shard, { force: true });
    mkdirSync(shard, { recursive: true });
    const res = recompose(proj, ["--skip", "team-formation", "--sensors", "off", "--review", "none"]);
    expect(res.status).not.toBe(0);
    expect(readFileSync(statePath, "utf-8")).toBe(before);
    const auditDir = join(seededRecordDir(proj), "audit");
    for (const file of readdirSync(auditDir).filter((name) => join(auditDir, name) !== shard)) {
      expect(readFileSync(join(auditDir, file), "utf-8")).not.toContain("**Event**: RECOMPOSED");
    }
  });

  test("a refused flip applies none of its settings, and settings alone go through config set", () => {
    const { proj, statePath } = running();
    const before = readFileSync(statePath, "utf-8");
    const frozen = recompose(proj, ["--skip", "feasibility", "--sensors", "off"]);
    expect(frozen.status).not.toBe(0);
    expect(readFileSync(statePath, "utf-8")).toBe(before);
    // Summary confirmation off is the person's own switch: a recompose that
    // carries it without them is refused whole, so the stage change does not
    // land alone. (An unattended run always refuses it; the fixture profile's
    // presence bypass would otherwise let it through.)
    const summaryOff = recompose(proj, ["--skip", "team-formation", "--summary-confirmation", "off"], { AIDLC_UNATTENDED: "1" });
    expect(summaryOff.status).not.toBe(0);
    expect(readFileSync(statePath, "utf-8")).toBe(before);
    const alone = recompose(proj, ["--sensors", "off"]);
    expect(alone.status).not.toBe(0);
    expect(`${alone.stdout}${alone.stderr}`).toContain("recompose requires at least one flip; apply a setting on its own with config set.");
    expect(readFileSync(statePath, "utf-8")).toBe(before);
  });
});

describe("t351 (7) every conductor surface offers the save and never writes scope files itself", () => {
  const harnesses = ["claude", "codex", "copilot", "cursor", "kiro", "kiro-ide", "opencode"];
  // A conductor reads the composer.md beside its SKILL.md when a plan is composed.
  const read = (surface: string) => {
    const text = readConductorSurface(surface);
    if (!surface.endsWith("/skills/aidlc/SKILL.md")) return text;
    return `${text}\n${readFileSync(join(REPO_ROOT, surface.replace(/SKILL\.md$/, "composer.md")), "utf-8")}`;
  };

  test("each SKILL.md with its composer.md offers Approve and save as scope and saves on request", () => {
    for (const harness of harnesses) {
      const surface = `harness/${harness}/skills/aidlc/SKILL.md`;
      const text = read(surface);
      expect(text, surface).toContain("Approve / Approve and save as scope / Edit the plan / Reject");
      expect(text, surface).toContain("{{INVOKE}} engine scope save --name <name>");
      // The save at the gate rides the creation, never a command after it.
      expect(text, surface).toContain("add `--save-as <name>` to step 3's `next` command");
      expect(text, surface).toContain('"save this plan as quick-fix"');
      expect(text, surface).toContain("on Approve all run ONE recompose carrying the stage changes and the settings as its flags");
      expect(text, surface).not.toContain("author the two files");
      expect(text, surface).not.toContain("APPENDS approved composed scopes");
      expect(text, surface).not.toContain("approved scope write runs INSIDE the dispatched composer");
    }
  });

  test("Codex shows the four-choice custom gate as one numbered list", () => {
    // Its question tool takes at most three options, so splitting the gate
    // would ask for a decision before every choice is on screen.
    const text = read("harness/codex/skills/aidlc/SKILL.md");
    expect(text).toContain(
      "four choices, more than `request_user_input` takes: render that gate as numbered prose (1 to 4) in one message, never split across calls",
    );
  });

  test("the composer returns the base and changes and writes no scope file", () => {
    const agent = read("core/agents/aidlc-composer-agent.md");
    for (const phrase of ["base_scope", "plan_changes", "baseScope", "you never write a scope file", "### Step 10: Nothing to write"]) {
      expect(agent, phrase).toContain(phrase);
    }
    expect(agent).not.toContain("Author BOTH files");
    expect(read("core/knowledge/aidlc-composer-agent/composing.md")).toContain("Neither route writes a scope file.");
  });

  test("the front dispatch names the save and the custom creation", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    const d = nextDirective(proj, ["compose", "fix the token bug"]);
    expect(d.kind).toBe("print");
    expect(d.message).toContain("Approve / Approve and save as scope / Edit the plan / Reject");
    expect(d.message).toContain("scope save --name <name>");
    expect(d.message).toContain("pass --save-as <name> with those flags: the creation then saves the plan as that scope");
    expect(d.message).toContain("create it with --scope <baseScope> plus --skip <changes.skip> and --add <changes.add>");
  });
});

describe("t351 (8) a custom plan starts from classic's ceremony, whatever stock scope it runs on", () => {
  // Issue #1552: a custom plan near bugfix showed bugfix's summary
  // confirmation on. It picks its own stages but starts from the ceremony a
  // person gets without composing.
  const CLASSIC = {
    guard_policy: "off",
    scope_settings: { sensors: "on", learnings: "on", summary_confirmation: "off", plan_approval: "on", collaborators: "off", review_cap: "advisory" },
  } as const;
  // A conductor reads the composer.md beside its SKILL.md when a plan is composed.
  const read = (surface: string) => {
    const text = readConductorSurface(surface);
    const composer = surface.endsWith("/skills/aidlc/SKILL.md")
      ? `\n${readFileSync(join(REPO_ROOT, surface.replace(/SKILL\.md$/, "composer.md")), "utf-8")}`
      : "";
    return `${text}${composer}`.replace(/\s+/g, " ");
  };

  function validate(proj: string, proposal: unknown, route: string[]) {
    const path = join(proj, "proposal.json");
    writeFileSync(path, JSON.stringify(proposal));
    const run = spawnSync(BUN, [GRAPH_TOOL, "validate-grid", "--proposal", path, ...route, "--project-dir", proj], {
      encoding: "utf-8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj },
    });
    return { status: run.status, out: run.stdout + run.stderr, body: JSON.parse(run.stdout) as Record<string, unknown> };
  }

  test("customPlanStart is classic's Guard Policy and settings, and nothing when classic is not enabled", () => {
    withEnvAndFreshCaches(POLICY_ENV, () => {
      expect(customPlanStart()).toEqual(CLASSIC);
      expect(customPlanStart()).toEqual({ guard_policy: scopeGuardPolicyDefault("classic"), scope_settings: scopeSettingsOf("classic")! });
    });
    const proj = createTestProject();
    tempDirs.push(proj);
    const scopes = join(proj, "scopes");
    cpSync(join(REPO_ROOT, "core", "scopes"), scopes, { recursive: true });
    rmSync(join(scopes, "aidlc-classic.md"));
    withEnvAndFreshCaches({ ...POLICY_ENV, AIDLC_SCOPES_DIR: scopes }, () => {
      expect(customPlanStart()).toBeNull();
    });
  });

  test("validate-grid echoes custom_start on every run but --matched", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    const plan = { stages: composedGrid(), scopeSettings: CLASSIC.scope_settings, guardPolicy: CLASSIC.guard_policy, depth: "Standard" };
    const unrouted = validate(proj, { stages: composedGrid() }, []);
    expect(unrouted.status, unrouted.out).toBe(0);
    expect(unrouted.body.custom_start).toEqual(CLASSIC);
    const custom = validate(proj, plan, ["--custom"]);
    expect(custom.status, custom.out).toBe(0);
    expect(custom.body.custom_start).toEqual(CLASSIC);
    const matched = validate(proj, { ...plan, stages: stockGrid("bugfix") }, ["--matched", "bugfix"]);
    expect(matched.status, matched.out).toBe(0);
    expect(matched.body).not.toHaveProperty("custom_start");
  });

  test("validate-grid echoes matched_start, the stock scope's own depth, Guard Policy and settings, on every run", () => {
    // A report composed on macOS (nightly 11-01) missed aidlc-bugfix.md, guessed
    // every setting on and a relaxed Guard Policy, and the card said they were bugfix's.
    const BUGFIX = {
      scope: "bugfix",
      depth: "minimal",
      guard_policy: "off",
      scope_settings: { sensors: "on", learnings: "off", summary_confirmation: "off", plan_approval: "on", collaborators: "off", review_cap: "advisory" },
    };
    withEnvAndFreshCaches(POLICY_ENV, () => {
      expect(BUGFIX).toEqual({
        scope: "bugfix",
        depth: loadScopeMapping().bugfix.depth.toLowerCase(),
        guard_policy: scopeGuardPolicyDefault("bugfix"),
        scope_settings: scopeSettingsOf("bugfix")!,
      });
    });
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    const unrouted = validate(proj, { stages: stockGrid("bugfix") }, ["--report"]);
    expect(unrouted.status, unrouted.out).toBe(0);
    expect(unrouted.body.matched_start).toEqual(BUGFIX);
    // One flip from bugfix: the nearest stock scope is still the one it names.
    const near = validate(proj, { stages: { ...stockGrid("bugfix"), "deployment-execution": "SKIP" } }, ["--report"]);
    expect(near.status, near.out).toBe(0);
    expect((near.body.nearest_stock as Array<{ scope: string }>)[0].scope).toBe("bugfix");
    expect(near.body.matched_start).toEqual(BUGFIX);
    // The macOS proposal itself: it passes, and the stock values sit beside the changes it would make.
    const ALL_ON = { sensors: "on", learnings: "on", summary_confirmation: "on", plan_approval: "on", collaborators: "on", review_cap: "advisory" };
    const guessed = validate(proj, { stages: stockGrid("bugfix"), scopeSettings: ALL_ON, guardPolicy: "relaxed" }, ["--report", "--matched", "bugfix"]);
    expect(guessed.status, guessed.out).toBe(0);
    expect(guessed.body.matched_start).toEqual(BUGFIX);
    expect(guessed.body.creation_settings).toEqual({ learnings: "on", summary_confirmation: "on", collaborators: "on" });
    const custom = validate(proj, { stages: composedGrid(), scopeSettings: CLASSIC.scope_settings, guardPolicy: "off", depth: "Standard" }, ["--custom"]);
    expect(custom.status, custom.out).toBe(0);
    const nearestCustom = (custom.body.nearest_stock as Array<{ scope: string }>)[0].scope;
    expect((custom.body.matched_start as { scope: string }).scope).toBe(nearestCustom);
    // Any stock scope, not only bugfix: an express grid names express's own values.
    const express = validate(proj, { stages: stockGrid("express") }, []);
    expect(express.status, express.out).toBe(0);
    withEnvAndFreshCaches(POLICY_ENV, () => {
      expect(express.body.matched_start).toEqual({
        scope: "express",
        depth: loadScopeMapping().express.depth.toLowerCase(),
        guard_policy: scopeGuardPolicyDefault("express"),
        scope_settings: scopeSettingsOf("express")!,
      });
    });
  });

  test("on a bugfix base, classic's ceremony becomes this work's settings at creation, with no typed switch", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    // Three stages past bugfix: too far to match, so the plan runs on bugfix.
    const nearBugfix = { ...stockGrid("bugfix"), "user-stories": "EXECUTE", "units-generation": "EXECUTE", "feedback-optimization": "EXECUTE" };
    const plan = { stages: nearBugfix, scopeSettings: CLASSIC.scope_settings, guardPolicy: CLASSIC.guard_policy, depth: "Standard" };
    const validated = validate(proj, plan, ["--custom"]);
    expect(validated.status, validated.out).toBe(0);
    expect(validated.body).toMatchObject({ routing: "custom", base_scope: "bugfix" });
    // bugfix asks no learnings question; classic does, so the plan turns it back on.
    expect(validated.body.creation_settings).toEqual({ learnings: "on" });
    // What the conductor runs on approval: no --guard-policy for off, one flag per creation setting.
    const changes = validated.body.plan_changes as { skip: string[]; add: string[] };
    const args = ["intent-create", "--scope", "bugfix", "--learnings", "on", "--arguments", "x", "--label", "classic-ceremony"];
    if (typeof validated.body.creation_depth === "string") args.push("--depth", validated.body.creation_depth);
    if (changes.skip.length > 0) args.push("--skip", changes.skip.join(","));
    if (changes.add.length > 0) args.push("--add", changes.add.join(","));
    const created = spawnSync(BUN, [UTIL, ...args, "--project-dir", proj], {
      encoding: "utf-8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0", AIDLC_UNATTENDED: "0" },
    });
    expect(created.status, created.stdout + created.stderr).toBe(0);
    const state = stateOf(proj);
    expect(state).toMatch(/^- \*\*Learnings\*\*: on\b/m);
    expect(state).toMatch(/^- \*\*Summary Confirmation\*\*: off\b/m);
    expect(state).toMatch(/^- \*\*Guard Policy\*\*: off\b/m);
    expect(state).toMatch(/^- \*\*Plan Approval\*\*: on\b/m);
  });

  test("on an express base, the plan approval the gate showed reaches the new work", () => {
    // express builds code plans without asking; classic asks. The gate shows
    // on, so creation must carry --plan-approval on, not inherit express's off.
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    const nearExpress = { ...stockGrid("express"), "user-stories": "EXECUTE", "units-generation": "EXECUTE", "feedback-optimization": "EXECUTE" };
    const plan = { stages: nearExpress, scopeSettings: CLASSIC.scope_settings, guardPolicy: CLASSIC.guard_policy, depth: "Minimal" };
    const validated = validate(proj, plan, ["--custom"]);
    expect(validated.status, validated.out).toBe(0);
    expect(validated.body).toMatchObject({ routing: "custom", base_scope: "express" });
    expect(validated.body.creation_settings).toEqual({ sensors: "on", learnings: "on", plan_approval: "on", review: "advisory" });
    // The conductor turns each creation setting into its fixed flag.
    const flags: Record<string, string> = {
      sensors: "--sensors", learnings: "--learnings", summary_confirmation: "--summary-confirmation", plan_approval: "--plan-approval", review: "--review",
    };
    const args = ["intent-create", "--scope", "express", "--arguments", "x", "--label", "express-plan"];
    for (const [key, value] of Object.entries(validated.body.creation_settings as Record<string, string>)) args.push(flags[key], value);
    const changes = validated.body.plan_changes as { skip: string[]; add: string[] };
    if (changes.skip.length > 0) args.push("--skip", changes.skip.join(","));
    if (changes.add.length > 0) args.push("--add", changes.add.join(","));
    const created = spawnSync(BUN, [UTIL, ...args, "--project-dir", proj], {
      encoding: "utf-8",
      env: { ...process.env, CLAUDE_PROJECT_DIR: proj, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0", AIDLC_UNATTENDED: "0" },
    });
    expect(created.status, created.stdout + created.stderr).toBe(0);
    const state = stateOf(proj);
    expect(state).toMatch(/^- \*\*Plan Approval\*\*: on\b/m);
    expect(state).toMatch(/^- \*\*Sensors\*\*: on\b/m);
    expect(state).toMatch(/^- \*\*Summary Confirmation\*\*: off\b/m);
  });

  test("every conductor passes a plan_approval creation setting, and no flag only for the person's skip", () => {
    for (const harness of ["claude", "codex", "copilot", "cursor", "kiro", "kiro-ide", "opencode"]) {
      const surface = `harness/${harness}/skills/aidlc/SKILL.md`;
      const text = read(surface);
      expect(text, surface).toContain("a `plan_approval` in `creationSettings` (a custom plan raising it on a base that builds without asking) becomes `--plan-approval` like the other settings");
      expect(text, surface).toContain("so keep the proposal as it is and pass no `--plan-approval` flag.");
      expect(text, surface).not.toContain("Plan approval keeps the value of the scope the plan runs on");
    }
    const dispatch = read("core/tools/aidlc-orchestrate.ts");
    expect(dispatch).toContain("a plan_approval in creationSettings becomes --plan-approval like the others");
    expect(dispatch).toContain("so pass no --plan-approval flag at all");
    expect(dispatch).not.toContain("plan approval keeps the scope's value");
    for (const surface of ["docs/guide/12-cli-commands.md", "docs/reference/03-orchestrator.md"]) {
      expect(read(surface), surface).not.toMatch(/four (scope settings|`scopeSettings`)/);
      expect(read(surface), surface).toContain("`plan_approval`");
    }
  });

  test("the composer starts a custom plan from custom_start and keeps its Guard Policy off", () => {
    for (const surface of ["core/agents/aidlc-composer-agent.md", "core/knowledge/aidlc-composer-agent/composing.md"]) {
      const text = read(surface);
      expect(text, surface).toContain("`custom_start.guard_policy`");
      expect(text, surface).toContain("`custom_start.scope_settings`");
      // An edit that turns a matched plan custom keeps what the gate showed.
      expect(text, surface).toContain("A matched proposal that the human's edit turns custom keeps the Guard Policy and settings the gate showed");
      // Rules no surface may state: settings from the nearest stock scope, and a
      // Guard Policy chosen from risk.
      expect(text, surface).not.toContain("reads the same file as its settings baseline");
      expect(text, surface).not.toContain("For a custom grid, start from the validator's nearest stock scope.");
      expect(text, surface).not.toMatch(/relaxed for a spike|points to relaxed|propose the value from the evidence/);
      expect(text, surface).not.toContain("or a custom plan's base scope");
    }
    // The evidence rules live in the knowledge file the agent defers to.
    expect(read("core/knowledge/aidlc-composer-agent/composing.md")).toContain("a custom plan turns it on only when either is HIGH");
    const dispatch = read("core/tools/aidlc-orchestrate.ts");
    expect(dispatch).toContain("a custom one starts from the classic scope's default, which the validator echoes as custom_start");
    expect(dispatch).not.toContain("a custom one the composer's choice");
  });

  test("the composer takes a matched plan's Guard Policy and settings from matched_start, never from a scope file", () => {
    for (const surface of ["core/agents/aidlc-composer-agent.md", "core/knowledge/aidlc-composer-agent/composing.md"]) {
      const text = read(surface);
      expect(text, surface).toContain("`matched_start.guard_policy`");
      expect(text, surface).toContain("`matched_start.scope_settings`");
      // The file a stock scope lives in is aidlc-<name>.md; the read missed it.
      expect(text, surface).not.toContain("under `scopesDir`");
      expect(text, surface).not.toContain("the order the scope loader reads it");
      expect(text, surface).not.toMatch(/from (its|that one scope) `\.md`/);
    }
    // Settings asked for in the first write can only be guessed: the echo comes
    // with that run (a Windows nightly, 11-03, wrote every setting on before it).
    const persona = read("core/agents/aidlc-composer-agent.md");
    expect(persona).toContain("the first run checks the grid alone");
    expect(persona).not.toContain('For a front/report proposal, write the file as `{ "stages": <grid>, "scopeSettings": <settings> }`');
  });
});

describe("t351 (9) a tailored plan's scores are on its first audit entry (#2575)", () => {
  // The front compose dispatch opens a score record for its request, the
  // composer's `graph ars` fills it, and creation of the plan the composer
  // validated writes the scores on WORKFLOW_STARTED and spends the record.
  const SCORES = ["--iae", "0.35", "--csu", "0.39", "--ve", "0.40", "--r", "0.35", "--ua", "0.30"];
  const RECORDED = "**ARS Scores**: IAE 0.35, CSU 0.39, VE 0.40, R 0.35, UA 0.30";
  const engineDir = (proj: string) => join(proj, "aidlc", "spaces", "default", "intents", ".aidlc-engine");
  const recordOf = (proj: string) => join(engineDir(proj), "composer-scores.json");
  const requestOf = (message: string): string => {
    const id = /--request ([0-9a-f]{8})/.exec(message)?.[1];
    expect(id, message).toBeDefined();
    return id as string;
  };
  function compose(proj: string, args: string[] = ["compose", "fix the flaky date parser"]): string {
    const d = nextDirective(proj, args);
    expect(d.kind, d.message).toBe("print");
    return requestOf(d.message);
  }
  function screen(proj: string, extra: string[] = ["--method", "codekb"]): void {
    const ars = runTool(proj, "aidlc-graph.ts", ["ars", ...SCORES, "--project-type", "brownfield", ...extra]);
    expect(ars.status, ars.out).toBe(0);
  }
  function propose(proj: string, grid: unknown): void {
    mkdirSync(engineDir(proj), { recursive: true });
    writeFileSync(join(engineDir(proj), "composer-proposal.json"), typeof grid === "string" ? grid : JSON.stringify({ stages: grid }));
  }

  test("the plan the composer validated records the five scores and the method, then the record is spent", () => {
    const proj = installedProject();
    const id = compose(proj);
    expect(JSON.parse(readFileSync(recordOf(proj), "utf-8"))).toEqual({ request: id, scanned: "greenfield" });
    screen(proj);
    propose(proj, composedGrid());
    const created = createComposed(proj, ["--plan-name", "date-parser-fix", "--request", id]);
    expect(created.status, created.out).toBe(0);
    const audit = auditOf(proj);
    expect(audit).toContain(RECORDED);
    expect(audit).toContain("**ARS Method**: codekb");
    expect(existsSync(recordOf(proj))).toBe(false);
    // Nothing is added to what the person sees, and the work moves on.
    expect(created.out).not.toContain("ARS");
    const after = nextDirective(proj, []);
    expect(after.kind).not.toBe("error");
    expect(after.message).not.toContain("intent create");
  });

  test("a matched plan records them too, and a screen with no method leaves the method out", () => {
    const proj = installedProject();
    const id = compose(proj);
    screen(proj, []);
    propose(proj, stockGrid("bugfix"));
    const created = runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", "bugfix", "--request", id, "--label", "date parser"]);
    expect(created.status, created.out).toBe(0);
    expect(auditOf(proj)).toContain(RECORDED);
    expect(auditOf(proj)).not.toContain("**ARS Method**");
  });

  test("an install with a stage switched off still records them (the plan is compared by its changes)", () => {
    const proj = installedProject();
    // A plugin selection marks a stage it leaves out `enabled: false`; the
    // proposal still names it, from the scope grid.
    const graphPath = join(proj, ".claude", "tools", "data", "stage-graph.json");
    const graph = JSON.parse(readFileSync(graphPath, "utf-8")) as Array<{ slug: string; enabled?: boolean }>;
    writeFileSync(graphPath, JSON.stringify(graph.map((s) => (s.slug === "market-research" ? { ...s, enabled: false } : s))));
    const id = compose(proj);
    screen(proj);
    const grid = composedGrid();
    expect(grid["market-research"]).toBe("SKIP");
    propose(proj, grid);
    const created = createComposed(proj, ["--request", id]);
    expect(created.status, created.out).toBe(0);
    expect(auditOf(proj)).toContain(RECORDED);
  });

  test("a report-only composition binds through the request its approval saved", () => {
    const proj = installedProject();
    const entry = compose(proj, ["compose", "--report", "scan.json"]);
    screen(proj);
    propose(proj, composedGrid());
    const approval = nextDirective(proj, [
      "--scope", "bugfix", "--add", ADD, "--skip", SKIP, "--plan-name", "date-parser-fix", "--request", entry, "--", "fix the parser",
    ]);
    expect(approval.kind, approval.message).toBe("print");
    const described = requestOf(approval.message);
    expect(described).not.toBe(entry);
    const created = createComposed(proj, ["--plan-name", "date-parser-fix", "--request", described]);
    expect(created.status, created.out).toBe(0);
    expect(auditOf(proj)).toContain(RECORDED);
  });

  test("another plan for the same request, or other work, records no scores", () => {
    // After a Reject the person names another plan for the same request.
    const rejected = installedProject();
    const id = compose(rejected);
    screen(rejected);
    propose(rejected, composedGrid());
    const other = runTool(rejected, "aidlc-utility.ts", ["intent-create", "--scope", "feature", "--request", id, "--label", "date parser"]);
    expect(other.status, other.out).toBe(0);
    expect(auditOf(rejected)).not.toContain("**ARS Scores**");
    expect(existsSync(recordOf(rejected))).toBe(false);
    // A plan created for other work never takes an open record's scores.
    const later = installedProject();
    compose(later);
    screen(later);
    propose(later, composedGrid());
    const plain = createComposed(later);
    expect(plain.status, plain.out).toBe(0);
    expect(auditOf(later)).not.toContain("**ARS Scores**");
    expect(existsSync(recordOf(later))).toBe(true);
  });

  test("a missing or unreadable proposal writes no scores and stops nothing", () => {
    for (const proposal of [null, "{"]) {
      const proj = installedProject();
      const id = compose(proj);
      screen(proj);
      if (proposal !== null) propose(proj, proposal);
      const created = createComposed(proj, ["--request", id]);
      expect(created.status, created.out).toBe(0);
      expect(auditOf(proj)).not.toContain("**ARS Scores**");
    }
  });

  test("a second dispatch opens a fresh record, and a mid-workflow compose opens none", () => {
    const proj = installedProject();
    compose(proj);
    screen(proj);
    const second = compose(proj, ["compose", "fix the date parser and its tests"]);
    expect(JSON.parse(readFileSync(recordOf(proj), "utf-8"))).toEqual({ request: second, scanned: "greenfield" });
    propose(proj, composedGrid());
    expect(createComposed(proj, ["--request", second]).status).toBe(0);
    expect(existsSync(recordOf(proj))).toBe(false);
    // The work now runs: a compose reshapes it, and its screen is not kept.
    const reshape = nextDirective(proj, ["compose", "drop the deployment stages"]);
    expect(reshape.kind, reshape.message).toBe("print");
    expect(reshape.message).toContain("RUNNING workflow");
    expect(existsSync(recordOf(proj))).toBe(false);
    screen(proj);
    expect(existsSync(recordOf(proj))).toBe(false);
  });
});

describe("t351 (10) the plan the person approved is the plan created", () => {
  // On Approve the agent types the custom plan's stage changes into the
  // creation command. The validator already worked them out and keeps them for
  // the request, so a list typed by hand that leaves a stage out creates
  // nothing, and the plan's own approval the step names creates every stage
  // the person approved.
  const TASK = "harden the deployment pipeline and add observability for our existing service";
  // The custom plan from the 2026-10-22 nightly (Codex, macOS): 18 stages after
  // Initialization, Intent Capture first.
  const RUNS = new Set([
    "workspace-scaffold", "workspace-detection", "state-init", "intent-capture", "feasibility", "scope-definition",
    "approval-handoff", "reverse-engineering", "practices-discovery", "requirements-analysis", "units-generation",
    "contract-design", "nfr-requirements", "nfr-design", "infrastructure-design", "code-generation", "build-and-test",
    "ci-pipeline", "deployment-pipeline", "deployment-execution", "observability-setup",
  ]);
  const SETTINGS = { sensors: "on", learnings: "on", summary_confirmation: "off", plan_approval: "on", collaborators: "off", review_cap: "advisory" };
  const engineDir = (proj: string) => join(proj, "aidlc", "spaces", "default", "intents", ".aidlc-engine");
  type Validated = {
    base_scope?: string; plan_changes?: { skip: string[]; add: string[] }; creation_depth?: string; summary?: { shown: number; depth?: string };
    creation_settings?: Record<string, string>; guard_policy?: string;
  };
  type Printed = { kind: string; message: string; narration: string };

  function plannedGrid(): Record<string, "EXECUTE" | "SKIP"> {
    return Object.fromEntries(Object.keys(stockGrid("classic")).map((slug) => [slug, RUNS.has(slug) ? "EXECUTE" : "SKIP"]));
  }
  function compose(proj: string, task = TASK): string {
    const d = nextDirective(proj, ["compose", task]);
    expect(d.kind, d.message).toBe("print");
    return /--request ([0-9a-f]{8})/.exec(d.message)?.[1] as string;
  }
  /** What the composer does before the gate: write its grid, validate it on its route. */
  function validate(proj: string, proposal: Record<string, unknown>, route: string[]): Validated {
    mkdirSync(engineDir(proj), { recursive: true });
    writeFileSync(join(engineDir(proj), "composer-proposal.json"), JSON.stringify(proposal));
    const run = runTool(proj, "aidlc-graph.ts", ["validate-grid", ...route]);
    expect(run.status, run.out).toBe(0);
    return JSON.parse(run.out.slice(run.out.indexOf("{"))) as Validated;
  }
  function next(proj: string, args: string[]): Printed {
    const res = runOrchestrateNext(ORCH, proj, args, { cwd: proj, env: process.env });
    const parsed = JSON.parse(res.out.split("\n").find((entry) => entry.trim().startsWith("{")) ?? "{}");
    return { kind: String(parsed.kind), message: String(parsed.message ?? ""), narration: String(parsed.narration ?? "") };
  }
  /** The `intent create` command a creation print names, its placeholders filled. */
  function creationOf(printed: Printed): string {
    const span = [...printed.message.matchAll(/`([^`]*)`/g)].map((m) => m[1]).find((s) => s.includes("intent create"));
    expect(span, printed.message).toBeDefined();
    return span as string;
  }
  // The creation as the agent runs it on the person's Approve: a setting the
  // print asks their message for names the message the hook kept for it.
  function runCreation(proj: string, printed: Printed): { status: number; out: string } {
    let args = creationOf(printed).split(" intent create ")[1].replace(/--label '[^']*'/, "--label hardening");
    const chat = { AIDLC_SESSION_OVERRIDE: "01995000-7a11-7000-8000-000000000352" };
    if (args.includes(`--message '${MESSAGE_SLOT}'`)) {
      const kept = spawnSync(BUN, [join(proj, ".claude", "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
        cwd: proj, encoding: "utf-8", env: { ...process.env, ...chat, CLAUDE_PROJECT_DIR: proj },
        input: JSON.stringify({
          hook_event_name: "UserPromptSubmit", session_id: chat.AIDLC_SESSION_OVERRIDE, cwd: proj, prompt: "Approve",
        }),
      });
      expect(kept.status, kept.stderr).toBe(0);
      const message = listMessages(proj).findLast((entry) => personsWordsText(entry.text) === "Approve");
      expect(message).toBeDefined();
      args = args.replace(`--message '${MESSAGE_SLOT}'`, `--message ${message!.id}`);
    }
    return runTool(proj, "aidlc-utility.ts", ["intent-create", ...args.split(/\s+/).filter(Boolean)], chat);
  }
  const lists = (changes: { skip: string[]; add: string[] }): string[] => [
    ...(changes.skip.length > 0 ? ["--skip", changes.skip.join(",")] : []),
    ...(changes.add.length > 0 ? ["--add", changes.add.join(",")] : []),
  ];
  /** A list that is not the plan's creates nothing: the `next` arguments of the
   *  plan's own approval the step names instead, as the agent runs it on Approve. */
  function approvalOf(step: Printed, description?: string): string[] {
    expect(step.kind, step.message).toBe("print");
    expect(step.message).not.toContain("intent create");
    const span = [...step.message.matchAll(/`([^`]*)`/g)].map((m) => m[1]).find((s) => s.includes(" next --scope "));
    expect(span, step.message).toBeDefined();
    const args = (span as string).split(" next ")[1].replace(" -- <creationDescription>", "").split(" ").filter(Boolean);
    return description === undefined ? args : [...args, "--", description];
  }

  for (const policy of ["off", "relaxed", "strict"] as const) {
    test(`Guard Policy ${policy}: a typed list that leaves out Intent Capture still creates every approved stage`, () => {
      const proj = installedProject();
      const id = compose(proj);
      const echoed = validate(
        proj,
        { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: policy, depth: "standard" },
        ["--custom"],
      );
      const base = echoed.base_scope as string;
      const approved = echoed.plan_changes as { skip: string[]; add: string[] };
      expect(approved.add).toContain("intent-capture");
      // The composer's screen after its validation keeps the plan too.
      expect(runTool(proj, "aidlc-graph.ts", ["ars", "--iae", "0.45", "--csu", "0.6", "--ve", "0.7", "--r", "0.65", "--ua", "0.55", "--method", "fallback"]).status).toBe(0);
      // The list the agent typed on Approve, Intent Capture left out.
      const typed = { skip: approved.skip, add: approved.add.filter((slug) => slug !== "intent-capture") };
      const step = next(proj, [
        "--scope", base, ...lists(typed),
        ...(echoed.creation_depth ? ["--depth", echoed.creation_depth] : []),
        ...(policy === "off" ? [] : ["--guard-policy", policy]),
        "--request", id,
      ]);
      const printed = next(proj, approvalOf(step));
      expect(printed.kind, printed.message).toBe("print");
      const creation = creationOf(printed);
      expect(creation).toContain(`--add ${approved.add.join(",")}`);
      if (approved.skip.length > 0) expect(creation).toContain(`--skip ${approved.skip.join(",")}`);
      expect(printed.narration).toContain("Setting up the plan you approved for this:");
      const previewed = Number(/\((\d+) stages?, /.exec(printed.message)?.[1]);
      const created = runCreation(proj, printed);
      expect(created.status, created.out).toBe(0);
      const state = stateOf(proj);
      for (const slug of approved.add) expect(suffixOf(state, slug), slug).toBe("EXECUTE");
      for (const slug of approved.skip) expect(suffixOf(state, slug), slug).toBe("SKIP");
      // The count the person heard is the plan created.
      const executed = (/^- \*\*Stages to Execute\*\*: (.+)$/m.exec(state)?.[1] ?? "")
        .split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("0."));
      expect(previewed).toBe(executed.length);
      // The record names the plan approved at the gate, scores and all.
      const audit = auditOf(proj);
      expect(audit).toContain(`**Stages added**: ${approved.add.join(", ")}`);
      expect(audit).toContain("**ARS Scores**");
      // The work moves on to its first stage; creation is not offered again.
      const after = next(proj, []);
      expect(after.kind, after.message).not.toBe("error");
      expect(after.message).not.toContain("intent create");
    });
  }

  test("a matched plan is created as its stock scope, through its own approval when a stage change is typed beside it", () => {
    const proj = installedProject();
    const id = compose(proj, "fix the flaky date parser");
    const bugfix = withEnvAndFreshCaches(POLICY_ENV, () => ({ settings: scopeSettingsOf("bugfix")!, policy: scopeGuardPolicyDefault("bugfix") }));
    validate(proj, { stages: stockGrid("bugfix"), scopeSettings: bugfix.settings, guardPolicy: bugfix.policy }, ["--matched", "bugfix"]);
    const printed = next(proj, approvalOf(next(proj, ["--scope", "bugfix", "--skip", "deployment-pipeline", "--request", id])));
    expect(printed.kind, printed.message).toBe("print");
    expect(creationOf(printed)).not.toContain("--skip");
    expect(printed.narration).toContain("Setting up the bugfix workflow for this:");
  });

  test("a report-only composition's approval creates the plan kept for the entry it was composed from", () => {
    const proj = installedProject();
    const d = nextDirective(proj, ["compose", "--report", "scan.json"]);
    const entry = /--request ([0-9a-f]{8})/.exec(d.message)?.[1] as string;
    const echoed = validate(proj, { stages: composedGrid(), scopeSettings: STOCK_ON, guardPolicy: "strict", depth: "standard" }, ["--custom", "--report"]);
    const approved = echoed.plan_changes as { skip: string[]; add: string[] };
    expect(approved.add).toContain(ADD);
    const typed = { skip: approved.skip, add: approved.add.filter((slug) => slug !== ADD) };
    const step = next(proj, ["--scope", echoed.base_scope as string, ...lists(typed), "--request", entry, "--", "fix the parser"]);
    const printed = next(proj, approvalOf(step, "fix the parser"));
    expect(printed.kind, printed.message).toBe("print");
    expect(creationOf(printed)).toContain(`--add ${approved.add.join(",")}`);
  });

  test("with no plan kept for this request and scope, the typed list stands", () => {
    // A record an older version wrote: the request, no plan.
    const older = installedProject();
    const olderId = compose(older, "fix the flaky date parser");
    writeFileSync(join(engineDir(older), "composer-proposal.json"), JSON.stringify({ stages: composedGrid() }));
    expect(creationOf(next(older, ["--scope", "bugfix", "--add", ADD, "--skip", SKIP, "--request", olderId])))
      .toContain(`--skip ${SKIP} --add ${ADD}`);

    const proj = installedProject();
    const id = compose(proj);
    const echoed = validate(proj, { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "off", depth: "standard" }, ["--custom"]);
    const base = echoed.base_scope as string;
    expect(base).not.toBe("feature");
    // After a Reject the person names another plan with its own stage change:
    // the plan the gate showed is named once, and the same command creates theirs.
    const picked = ["--scope", "feature", "--skip", "code-generation", "--request", id];
    expect(next(proj, picked).message).toContain("run the same command again: it creates this plan as typed");
    expect(creationOf(next(proj, picked))).toContain("--skip code-generation");
    // Or picks the plan's own base with no stage changes: its stock grid.
    const plain = creationOf(next(proj, ["--scope", base, "--request", id]));
    expect(plain).not.toContain("--add");
    expect(plain).not.toContain("--skip");
    // A later compose dispatch replaces the record, so the earlier request keeps its typed list.
    compose(proj, "add observability only");
    const approved = echoed.plan_changes as { skip: string[]; add: string[] };
    const typed = { skip: approved.skip, add: approved.add.filter((slug) => slug !== "intent-capture") };
    expect(creationOf(next(proj, ["--scope", base, ...lists(typed), "--request", id]))).toContain(`--add ${typed.add.join(",")}`);
  });

  // The composer reads "our existing service" as existing code and plans for
  // it, while the folder holds no code the scan can see: creation keeps the
  // project type the plan was validated for, so Reverse Engineering stays on.
  test("a plan composed for existing code in a folder the scan finds empty is created with Reverse Engineering, as the gate showed", () => {
    const proj = installedProject();
    const id = compose(proj);
    const echoed = validate(
      proj,
      { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "off", depth: "standard" },
      ["--custom", "--project-type", "brownfield"],
    );
    const shown = echoed.summary?.shown as number;
    // The composer's screen after its validation keeps the type too.
    expect(runTool(proj, "aidlc-graph.ts", ["ars", "--iae", "0.35", "--csu", "0.75", "--ve", "0.8", "--r", "0.7", "--ua", "0.45", "--method", "fallback"]).status).toBe(0);
    expect(JSON.parse(readFileSync(join(engineDir(proj), "composer-scores.json"), "utf-8")).plan.projectType).toBe("brownfield");
    const printed = next(proj, [
      "--scope", echoed.base_scope as string, ...lists(echoed.plan_changes as { skip: string[]; add: string[] }),
      ...(echoed.creation_depth ? ["--depth", echoed.creation_depth] : []),
      "--request", id,
    ]);
    expect(printed.kind, printed.message).toBe("print");
    expect(creationOf(printed)).toContain("--project-type brownfield");
    expect(printed.narration).toContain(`Setting up the plan you approved for this: ${shown} stages, `);
    expect(printed.narration).not.toContain("The folder has no code yet");
    expect(printed.narration).not.toContain("This folder already has code");
    const created = runCreation(proj, printed);
    expect(created.status, created.out).toBe(0);
    const state = stateOf(proj);
    expect(suffixOf(state, "reverse-engineering")).toBe("EXECUTE");
    expect(state).toContain("- **Project Type**: Brownfield");
    expect(state).toContain("- **Project Type Source**: the plan you approved");
    const executed = (/^- \*\*Stages to Execute\*\*: (.+)$/m.exec(state)?.[1] ?? "")
      .split(",").map((n) => n.trim()).filter((n) => n && !n.startsWith("0."));
    expect(executed.length).toBe(shown);
  });

  test("a matched plan composed for existing code is created for existing code too", () => {
    const proj = installedProject();
    const id = compose(proj, "fix the flaky date parser in our existing service");
    const bugfix = withEnvAndFreshCaches(POLICY_ENV, () => ({ settings: scopeSettingsOf("bugfix")!, policy: scopeGuardPolicyDefault("bugfix") }));
    const echoed = validate(
      proj,
      { stages: stockGrid("bugfix"), scopeSettings: bugfix.settings, guardPolicy: bugfix.policy },
      ["--matched", "bugfix", "--project-type", "brownfield"],
    );
    const printed = next(proj, ["--scope", "bugfix", "--request", id]);
    expect(printed.kind, printed.message).toBe("print");
    expect(creationOf(printed)).toContain("--project-type brownfield");
    expect(printed.narration).toContain(`Setting up the bugfix workflow for this: ${echoed.summary?.shown} stages, `);
    expect(printed.narration).not.toContain("The folder has no code yet");
    expect(printed.narration).not.toContain("This folder already has code");
  });

  test("a plan composed on the scan's own type, a type the person typed, or the plain base after a Reject keeps the type creation had", () => {
    // Planned on the scan's type: nothing is added, and the line saying the
    // folder has no code yet still stands.
    const scanned = installedProject();
    const scannedId = compose(scanned);
    const onScan = validate(
      scanned,
      { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "off", depth: "standard" },
      ["--custom", "--project-type", "greenfield"],
    );
    const sameType = next(scanned, [
      "--scope", onScan.base_scope as string, ...lists(onScan.plan_changes as { skip: string[]; add: string[] }), "--request", scannedId,
    ]);
    expect(creationOf(sameType)).not.toContain("--project-type");
    expect(sameType.narration).toContain("The folder has no code yet");

    const proj = installedProject();
    const id = compose(proj);
    const echoed = validate(
      proj,
      { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "off", depth: "standard" },
      ["--custom", "--project-type", "brownfield"],
    );
    const base = echoed.base_scope as string;
    const approved = echoed.plan_changes as { skip: string[]; add: string[] };
    // The person's own word on the type is the one creation takes.
    const typed = creationOf(next(proj, ["--scope", base, ...lists(approved), "--project-type", "greenfield", "--request", id]));
    expect(typed).toContain("--project-type greenfield");
    expect(typed).not.toContain("--project-type brownfield");
    // After a Reject, the plain base with no stage changes is the person's own pick.
    expect(creationOf(next(proj, ["--scope", base, "--request", id]))).not.toContain("--project-type");
    // A record whose type is not one of the two words keeps its plan, with no type.
    const recordPath = join(engineDir(proj), "composer-scores.json");
    const record = JSON.parse(readFileSync(recordPath, "utf-8"));
    writeFileSync(recordPath, JSON.stringify({ ...record, plan: { ...record.plan, projectType: "existing code" } }));
    const retyped = { skip: approved.skip, add: approved.add.filter((slug) => slug !== "intent-capture") };
    const junk = creationOf(next(proj, approvalOf(next(proj, ["--scope", base, ...lists(retyped), "--request", id]))));
    expect(junk).toContain(`--add ${approved.add.join(",")}`);
    expect(junk).not.toContain("--project-type");
  });

  test("a type the composer took from the scan is not recorded as the person's when their code arrives before Approve", () => {
    // The folder scans as a new project when the composer plans, so it plans
    // on that type; the person adds their code while the gate waits.
    const proj = installedProject();
    const id = compose(proj);
    const echoed = validate(
      proj,
      { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "off", depth: "standard" },
      ["--custom", "--project-type", "greenfield"],
    );
    cpSync(join(FIXTURES_DIR, "brownfield-todo"), proj, { recursive: true });
    const printed = next(proj, [
      "--scope", echoed.base_scope as string, ...lists(echoed.plan_changes as { skip: string[]; add: string[] }),
      ...(echoed.creation_depth ? ["--depth", echoed.creation_depth] : []),
      "--request", id,
    ]);
    expect(printed.kind, printed.message).toBe("print");
    expect(creationOf(printed)).not.toContain("--project-type");
    expect(printed.narration).not.toContain("The folder has no code yet");
    const created = runCreation(proj, printed);
    expect(created.status, created.out).toBe(0);
    expect(created.out).not.toContain("(you said so)");
    const state = stateOf(proj);
    expect(state).toContain("- **Project Type**: Brownfield");
    expect(state).toContain("- **Project Type Source**: workspace scan");
  });

  // The composer reads a request for new work as a new project while the folder
  // already holds an app: the plan leaves out the Reverse Engineering its scope
  // runs on existing code, and nothing at the gate says the code was seen. The
  // work's start says it once, with the scan's own summary, and the way back it
  // names is real.
  const FOLDER_HAS_CODE =
    "This folder already has code in it (TypeScript; Vite, React; npm (package.json)). The plan you approved was made " +
    "as if this were a new project, so it leaves out Reverse Engineering, the step where I study the existing " +
    "code before the work starts. If the new work builds on that code, tell me and I'll put that step back.";
  const NEW_WORK = "build a new small text-message service, with no app or web pages";
  const timesSaid = (text: string, line: string): number => text.split(line).length - 1;
  /** The composer's new-project plan for an app folder, validated on its route: the approval's `next` arguments. */
  function newProjectOverCode(proj: string): string[] {
    cpSync(join(FIXTURES_DIR, "brownfield-todo"), proj, { recursive: true });
    const id = compose(proj, NEW_WORK);
    const echoed = validate(
      proj,
      { stages: { ...plannedGrid(), "reverse-engineering": "SKIP" }, scopeSettings: SETTINGS, guardPolicy: "off", depth: "standard" },
      ["--custom", "--project-type", "greenfield"],
    );
    return [
      "--scope", echoed.base_scope as string, ...lists(echoed.plan_changes as { skip: string[]; add: string[] }),
      ...(echoed.creation_depth ? ["--depth", echoed.creation_depth] : []),
      "--request", id,
    ];
  }

  test("a plan composed as a new project in a folder that already has code says so once when the work starts, and Reverse Engineering can still come back", () => {
    const proj = installedProject();
    const printed = next(proj, newProjectOverCode(proj));
    expect(printed.kind, printed.message).toBe("print");
    expect(creationOf(printed)).toContain("--project-type greenfield");
    expect(timesSaid(printed.narration, FOLDER_HAS_CODE), printed.narration).toBe(1);
    expect(printed.narration).not.toContain("The folder has no code yet");
    const created = runCreation(proj, printed);
    expect(created.status, created.out).toBe(0);
    const state = stateOf(proj);
    expect(state).toContain("- **Project Type**: Greenfield");
    expect(suffixOf(state, "reverse-engineering")).toBe("SKIP");
    // The type is the plan's, not the person's: the record and the creation say so.
    expect(state).toContain("- **Project Type Source**: the plan you approved");
    expect(auditOf(proj)).toContain("**Project Type Source**: the plan you approved");
    expect(created.out).toContain("Project type: Greenfield\n");
    expect(created.out).not.toContain("(you said so)");
    // Saying the work builds on that code puts its study back on the plan.
    const reclassified = runTool(proj, "aidlc-utility.ts", ["reclassify", "--project-type", "brownfield"]);
    expect(reclassified.status, reclassified.out).toBe(0);
    expect(suffixOf(stateOf(proj), "reverse-engineering")).toBe("EXECUTE");

    // The agent repeating the plan's own type on the approval is still the plan's.
    const repeated = installedProject();
    const typed = next(repeated, [...newProjectOverCode(repeated), "--project-type", "greenfield"]);
    expect(typed.kind, typed.message).toBe("print");
    expect(creationOf(typed)).toContain("--project-type greenfield");
    expect(timesSaid(typed.narration, FOLDER_HAS_CODE), typed.narration).toBe(1);
    const repeatedCreated = runCreation(repeated, typed);
    expect(repeatedCreated.status, repeatedCreated.out).toBe(0);
    expect(stateOf(repeated)).toContain("- **Project Type Source**: the plan you approved");
    expect(repeatedCreated.out).not.toContain("(you said so)");
  });

  test("a project type typed with the request is the person's own: nothing to hear, and the record says they said so", () => {
    const proj = installedProject();
    cpSync(join(FIXTURES_DIR, "brownfield-todo"), proj, { recursive: true });
    const proposal = next(proj, ["--project-type", "greenfield", NEW_WORK]);
    const first = /--propose <plan> --request ([0-9a-f]{8})/.exec(proposal.message)?.[1];
    expect(first, proposal.message).toBeDefined();
    const offer = rawNext(proj, ["--propose", "compose", "--request", first as string]);
    const command = String(offer.compose_command ?? "");
    expect(command, JSON.stringify(offer)).toContain("--project-type greenfield");
    const dispatch = next(proj, command.split(" next ")[1].split(" ").filter(Boolean));
    expect(dispatch.message).toContain("This request carries --project-type greenfield");
    const id = /--request ([0-9a-f]{8})/.exec(command)?.[1] as string;
    const echoed = validate(
      proj,
      { stages: { ...plannedGrid(), "reverse-engineering": "SKIP" }, scopeSettings: SETTINGS, guardPolicy: "off", depth: "standard" },
      ["--custom", "--project-type", "greenfield"],
    );
    const printed = next(proj, [
      "--scope", echoed.base_scope as string, ...lists(changesOf(echoed)),
      ...(echoed.creation_depth ? ["--depth", echoed.creation_depth] : []),
      "--project-type", "greenfield", "--request", id,
    ]);
    expect(printed.kind, printed.message).toBe("print");
    expect(creationOf(printed)).toContain("--project-type greenfield");
    expect(printed.narration).not.toContain(FOLDER_HAS_CODE);
    const created = runCreation(proj, printed);
    expect(created.status, created.out).toBe(0);
    expect(created.out).toContain("Project type: Greenfield (you said so)");
    expect(stateOf(proj)).toContain("- **Project Type Source**: you");
  });

  test("after a Reject, the plan's base picked with the person's own project type is theirs", () => {
    const proj = installedProject();
    const args = newProjectOverCode(proj);
    const base = args[args.indexOf("--scope") + 1];
    const id = args[args.indexOf("--request") + 1];
    const printed = next(proj, ["--scope", base, "--project-type", "greenfield", "--request", id]);
    expect(printed.kind, printed.message).toBe("print");
    expect(printed.narration).not.toContain(FOLDER_HAS_CODE);
    const created = runCreation(proj, printed);
    expect(created.status, created.out).toBe(0);
    expect(created.out).toContain("Project type: Greenfield (you said so)");
    expect(stateOf(proj)).toContain("- **Project Type Source**: you");
  });

  test("a matched plan composed as a new project in a folder that already has code says so too", () => {
    const proj = installedProject();
    cpSync(join(FIXTURES_DIR, "brownfield-todo"), proj, { recursive: true });
    const id = compose(proj, NEW_WORK);
    const express = withEnvAndFreshCaches(POLICY_ENV, () => ({ settings: scopeSettingsOf("express")!, policy: scopeGuardPolicyDefault("express") }));
    validate(
      proj,
      { stages: stockGrid("express"), scopeSettings: express.settings, guardPolicy: express.policy },
      ["--matched", "express", "--project-type", "greenfield"],
    );
    const printed = next(proj, ["--scope", "express", "--request", id]);
    expect(printed.kind, printed.message).toBe("print");
    expect(creationOf(printed)).toContain("--project-type greenfield");
    expect(timesSaid(printed.narration, FOLDER_HAS_CODE), printed.narration).toBe(1);
  });

  // The gate shows the plan's depth, its Guard Policy and its settings beside
  // its stages, and the agent is told to type them on Approve. One it leaves
  // out comes from the plan the validator kept, so the work runs as approved.
  // A value typed with the command stays as typed: unlike a retyped stage
  // list, it may be the person's own word at Approve.
  const FLAGS: Record<string, string> = {
    sensors: "--sensors", learnings: "--learnings", summary_confirmation: "--summary-confirmation",
    plan_approval: "--plan-approval", collaborators: "--collaborators", review: "--review",
  };
  const FIELDS: Record<string, string> = {
    sensors: "Sensors", learnings: "Learnings", summary_confirmation: "Summary Confirmation",
    plan_approval: "Plan Approval", collaborators: "Collaborators", review: "Review Override",
  };
  const CHAT = "01995000-7a11-7000-8000-000000000352";
  function nextInChat(proj: string, args: string[]): Printed {
    const res = runOrchestrateNext(ORCH, proj, args, { cwd: proj, env: { ...process.env, AIDLC_SESSION_OVERRIDE: CHAT } });
    const parsed = JSON.parse(res.out.split("\n").find((entry) => entry.trim().startsWith("{")) ?? "{}");
    return { kind: String(parsed.kind), message: String(parsed.message ?? ""), narration: String(parsed.narration ?? "") };
  }
  const nearExpress = (): Record<string, string> =>
    ({ ...stockGrid("express"), "user-stories": "EXECUTE", "units-generation": "EXECUTE", "feedback-optimization": "EXECUTE" });

  test("Approve that types only the stage list still creates the depth, settings and Guard Policy the gate showed", () => {
    const proj = installedProject();
    const id = compose(proj);
    const echoed = validate(proj, { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "relaxed", depth: "standard" }, ["--custom"]);
    const base = echoed.base_scope as string;
    const settings = echoed.creation_settings ?? {};
    expect(echoed.creation_depth).toBe("standard");
    expect(Object.keys(settings).length).toBeGreaterThan(0);
    expect(withEnvAndFreshCaches(POLICY_ENV, () => scopeGuardPolicyDefault(base))).toBe("off");
    const printed = nextInChat(proj, ["--scope", base, ...lists(echoed.plan_changes as { skip: string[]; add: string[] }), "--request", id]);
    expect(printed.kind, printed.message).toBe("print");
    const creation = creationOf(printed);
    expect(creation).toContain("--depth standard");
    for (const [key, value] of Object.entries(settings)) expect(creation).toContain(`${FLAGS[key]} ${value}`);
    expect(creation).toContain("--guard-policy relaxed");
    expect(creation).toContain(`--message '${MESSAGE_SLOT}'`);
    const created = runCreation(proj, printed);
    expect(created.status, created.out).toBe(0);
    const state = stateOf(proj);
    expect(state).toMatch(/^- \*\*Depth\*\*: Standard\b/m);
    expect(state).toMatch(/^- \*\*Guard Policy\*\*: relaxed\b/m);
    for (const [key, value] of Object.entries(settings)) {
      expect(state, key).toMatch(new RegExp(`^- \\*\\*${FIELDS[key]}\\*\\*: ${value}\\b`, "m"));
    }
  });

  test("a depth or setting typed with Approve stays as typed", () => {
    const proj = installedProject();
    const id = compose(proj);
    const echoed = validate(proj, { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "relaxed", depth: "standard" }, ["--custom"]);
    const [key, value] = Object.entries(echoed.creation_settings ?? {}).find(([k]) => k !== "review") as [string, string];
    const other = value === "on" ? "off" : "on";
    const creation = creationOf(nextInChat(proj, [
      "--scope", echoed.base_scope as string, ...lists(echoed.plan_changes as { skip: string[]; add: string[] }),
      "--depth", "comprehensive", FLAGS[key], other, "--guard-policy", "strict", "--request", id,
    ]));
    expect(creation).toContain("--depth comprehensive");
    expect(creation).not.toContain("--depth standard");
    expect(creation).toContain(`${FLAGS[key]} ${other}`);
    expect(creation).not.toContain(`${FLAGS[key]} ${value}`);
    expect(creation).toContain("--guard-policy strict");
    expect(creation).not.toContain("--guard-policy relaxed");
  });

  test("what the person said for this request before it was created is left for creation to apply", () => {
    // On an express base the plan turns plan approval on; the person asked for
    // it off at the gate, so the plan's on never goes over their words.
    const proj = installedProject();
    const id = compose(proj);
    const echoed = validate(proj, { stages: nearExpress(), scopeSettings: SETTINGS, guardPolicy: "off", depth: "minimal" }, ["--custom"]);
    expect(echoed.base_scope).toBe("express");
    expect(echoed.creation_settings).toMatchObject({ plan_approval: "on", learnings: "on" });
    recordPlanApprovalCreationGrant(proj, CHAT);
    recordCeremoniesAtCreation(proj, CHAT, { learnings: "off" }, false);
    const printed = nextInChat(proj, ["--scope", "express", ...lists(echoed.plan_changes as { skip: string[]; add: string[] }), "--request", id]);
    const creation = creationOf(printed);
    expect(creation).not.toContain("--plan-approval");
    expect(creation).not.toContain("--learnings");
    expect(creation).toContain("--sensors on");
    const created = runCreation(proj, printed);
    expect(created.status, created.out).toBe(0);
    const state = stateOf(proj);
    expect(state).toMatch(/^- \*\*Plan Approval\*\*: off\b/m);
    expect(state).toMatch(/^- \*\*Learnings\*\*: off\b/m);
    expect(state).toMatch(/^- \*\*Sensors\*\*: on\b/m);

    // The plan raises Guard Policy to relaxed on its off base; the person asked
    // for it off before the work existed, so their off stands.
    const policy = installedProject();
    const policyId = compose(policy);
    const raised = validate(policy, { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "relaxed", depth: "standard" }, ["--custom"]);
    expect(withEnvAndFreshCaches(POLICY_ENV, () => scopeGuardPolicyDefault(raised.base_scope as string))).toBe("off");
    expect(grantGuardPolicyAtCreation(policy, CHAT, null, "off").applied).toBe(true);
    const policyPrinted = nextInChat(policy, [
      "--scope", raised.base_scope as string, ...lists(raised.plan_changes as { skip: string[]; add: string[] }), "--request", policyId,
    ]);
    expect(creationOf(policyPrinted)).not.toContain("--guard-policy");
    expect(creationOf(policyPrinted)).toContain("--depth standard");
    const policyCreated = runCreation(policy, policyPrinted);
    expect(policyCreated.status, policyCreated.out).toBe(0);
    expect(stateOf(policy)).toMatch(/^- \*\*Guard Policy\*\*: off\b/m);
  });

  test("a depth or review level the person set for the next work before it existed is left for creation to apply", () => {
    // Set with no work selected ("make the next one comprehensive, with full
    // reviews"), kept by the setter for the request; the plan's own depth and
    // review level never go over it.
    const proj = installedProject();
    const id = compose(proj);
    const echoed = validate(proj, { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "relaxed", depth: "standard" }, ["--custom"]);
    expect(echoed.creation_depth).toBe("standard");
    expect(echoed.creation_settings).toMatchObject({ review: "advisory" });
    recordCeremoniesAtCreation(proj, CHAT, { depth: "comprehensive", review: "adversarial" }, false);
    const printed = nextInChat(proj, ["--scope", echoed.base_scope as string, ...lists(echoed.plan_changes as { skip: string[]; add: string[] }), "--request", id]);
    const creation = creationOf(printed);
    expect(creation).not.toContain("--depth");
    expect(creation).not.toContain("--review");
    expect(creation).toContain("--guard-policy relaxed");
    const created = runCreation(proj, printed);
    expect(created.status, created.out).toBe(0);
    const state = stateOf(proj);
    expect(state).toMatch(/^- \*\*Depth\*\*: Comprehensive\b/m);
    expect(state).toContain("- **Review Override**: adversarial");
  });

  test("a matched plan, the plain base after a Reject, and a kept value outside its words fill nothing", () => {
    // A matched plan has no list to tell an Approve from a plain pick of that
    // scope after a Reject, so its settings stay as typed.
    const matched = installedProject();
    const matchedId = compose(matched, "fix the flaky date parser");
    const bugfix = withEnvAndFreshCaches(POLICY_ENV, () => scopeSettingsOf("bugfix")!);
    const echoedMatched = validate(matched, { stages: stockGrid("bugfix"), scopeSettings: { ...bugfix, learnings: "on" }, guardPolicy: "relaxed" }, ["--matched", "bugfix"]);
    expect(echoedMatched.creation_settings).toEqual({ learnings: "on" });
    const plainMatched = creationOf(nextInChat(matched, ["--scope", "bugfix", "--request", matchedId]));
    expect(plainMatched).not.toContain("--learnings");
    expect(plainMatched).not.toContain("--guard-policy");

    const proj = installedProject();
    const id = compose(proj);
    const echoed = validate(proj, { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "relaxed", depth: "standard" }, ["--custom"]);
    const base = echoed.base_scope as string;
    const approved = echoed.plan_changes as { skip: string[]; add: string[] };
    const plain = creationOf(nextInChat(proj, ["--scope", base, "--request", id]));
    expect(plain).not.toContain("--depth");
    expect(plain).not.toContain("--guard-policy");
    for (const key of Object.keys(echoed.creation_settings ?? {})) expect(plain).not.toContain(FLAGS[key]);
    // A record edited by hand keeps its stage changes and nothing it cannot read.
    const recordPath = join(engineDir(proj), "composer-scores.json");
    const record = JSON.parse(readFileSync(recordPath, "utf-8"));
    writeFileSync(recordPath, JSON.stringify({
      ...record,
      plan: { ...record.plan, depth: "standard --plan-approval off", settings: { learnings: "on; rm" }, guardPolicy: "off" },
    }));
    const junk = creationOf(nextInChat(proj, ["--scope", base, ...lists(approved), "--request", id]));
    expect(junk).toContain(`--add ${approved.add.join(",")}`);
    expect(junk).not.toContain("--depth");
    expect(junk).not.toContain("--learnings");
    expect(junk).not.toContain("--guard-policy");
  });

  // The plan line the person approves names the depth the work is created at:
  // the validator hands it in its summary, read from the plan creation reads,
  // and the dispatch print gives the words. A depth the person named
  // themselves is not always the one used, so the line names none then.
  const RECORDED = { minimal: "Minimal", standard: "Standard", comprehensive: "Comprehensive" } as const;
  const depthOf = (state: string): string | undefined => /^- \*\*Depth\*\*: (\w+)\s*$/m.exec(state)?.[1];
  const DEPTH_SLOT = "approval questions, <depth> depth (<detail>)\"";
  const GLOSSES = [
    "\"the least detail in each document\" for minimal",
    "\"a balanced amount of detail in each document\" for standard",
    "\"the most detail in each document\" for comprehensive",
  ];
  const NO_DEPTH = "\"Plan: <scopeName>, <shown> stages, <gates> approval questions\",";

  test("a tailored plan's own depth is the one its summary names and the one the work is created at", () => {
    const proj = installedProject();
    const id = compose(proj);
    const echoed = validate(proj, { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "off", depth: "comprehensive" }, ["--custom"]);
    const base = echoed.base_scope as string;
    // No stock scope a plan with Guard Policy off runs on is comprehensive, so
    // the plan names its own depth.
    expect(echoed.creation_depth).toBe("comprehensive");
    expect(echoed.summary?.depth).toBe("comprehensive");
    // On Approve the agent typed a stage list that leaves one out, with no
    // depth; the plan's own approval the step names carries it.
    const approved = echoed.plan_changes as { skip: string[]; add: string[] };
    expect(approved.add.length).toBeGreaterThan(0);
    const typed = { skip: approved.skip, add: approved.add.slice(1) };
    const printed = next(proj, approvalOf(next(proj, ["--scope", base, ...lists(typed), "--request", id])));
    const created = runCreation(proj, printed);
    expect(created.status, created.out).toBe(0);
    expect(depthOf(stateOf(proj))).toBe(RECORDED.comprehensive);
  });

  test("each depth a tailored plan names is the one its summary names and the work is created at, its base's or not", () => {
    const onBase = new Set<boolean>();
    for (const depth of ["minimal", "standard", "comprehensive"] as const) {
      const proj = installedProject();
      const id = compose(proj);
      const echoed = validate(proj, { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "off", depth }, ["--custom"]);
      const base = echoed.base_scope as string;
      const baseDepth = withEnvAndFreshCaches(POLICY_ENV, () => loadScopeMapping()[base].depth.toLowerCase());
      onBase.add(baseDepth === depth);
      expect(echoed.creation_depth, depth).toBe(baseDepth === depth ? undefined : depth);
      expect(echoed.summary?.depth, depth).toBe(depth);
      // The approval as composer.md has the agent run it.
      const printed = next(proj, [
        "--scope", base, ...lists(echoed.plan_changes as { skip: string[]; add: string[] }),
        ...(echoed.creation_depth ? ["--depth", echoed.creation_depth] : []), "--request", id,
      ]);
      const created = runCreation(proj, printed);
      expect(created.status, created.out).toBe(0);
      expect(depthOf(stateOf(proj)), depth).toBe(RECORDED[depth]);
    }
    // Both ways a plan carries its depth are met: its own, and its base's.
    expect([...onBase].sort()).toEqual([false, true]);
  });

  test("a matched plan's summary names its stock scope's own depth, the one the work is created at", () => {
    const proj = installedProject();
    const id = compose(proj, "fix the flaky date parser");
    const bugfix = withEnvAndFreshCaches(POLICY_ENV, () => ({
      settings: scopeSettingsOf("bugfix")!, policy: scopeGuardPolicyDefault("bugfix"), depth: loadScopeMapping().bugfix.depth,
    }));
    // The composer's screening run names no plan yet, so no depth.
    expect(validate(proj, { stages: stockGrid("bugfix") }, []).summary?.depth).toBeUndefined();
    const echoed = validate(proj, { stages: stockGrid("bugfix"), scopeSettings: bugfix.settings, guardPolicy: bugfix.policy }, ["--matched", "bugfix"]);
    expect(echoed.summary?.depth).toBe(bugfix.depth.toLowerCase());
    const created = runCreation(proj, next(proj, ["--scope", "bugfix", "--request", id]));
    expect(created.status, created.out).toBe(0);
    expect(depthOf(stateOf(proj))).toBe(bugfix.depth);
  });

  test("the offer's plan line names the depth and what it means, and none when the person typed one with the request", () => {
    const plain = nextDirective(installedProject(), ["compose", TASK]).message;
    expect(plain).toContain(DEPTH_SLOT);
    for (const gloss of GLOSSES) expect(plain).toContain(gloss);
    // The note on how final the composer's plan is comes before the line, not after its depth clause.
    expect(plain).toContain("in plain words (the composer's mode is FINAL for the grid it returned:");
    expect(plain.indexOf("in plain words (the composer's mode is FINAL")).toBeLessThan(plain.indexOf(DEPTH_SLOT));
    const typed = nextDirective(installedProject(), ["compose", "--depth", "minimal", TASK]).message;
    expect(typed).toContain("This request carries --depth minimal");
    expect(typed).toContain(NO_DEPTH);
    expect(typed).not.toContain("<depth> depth");
  });

  test("the offer's plan line names no depth in the chat that set one before the work existed", () => {
    const proj = installedProject();
    const first = nextInChat(proj, ["compose", TASK]);
    expect(first.kind, first.message).toBe("print");
    expect(first.message).toContain(DEPTH_SLOT);
    const id = /--request ([0-9a-f]{8})/.exec(first.message)?.[1] as string;
    // Set with no work selected ("make it comprehensive"), kept by the setter for this request.
    recordCeremoniesAtCreation(proj, CHAT, { depth: "comprehensive" }, false);
    const again = nextInChat(proj, ["compose", "--request", id]);
    expect(again.kind, again.message).toBe("print");
    expect(again.message).toContain(NO_DEPTH);
    expect(again.message).not.toContain("<depth> depth");
  });

  test("a compose over running work names no depth: the work keeps its own", () => {
    const proj = createTestProject();
    tempDirs.push(proj);
    seedAidlcMemory(proj);
    seedStateFile(proj, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const d = nextDirective(proj, ["compose", "drop team-formation"]);
    expect(d.message).toContain("RUNNING workflow");
    expect(d.message).toContain(NO_DEPTH);
    expect(d.message).not.toContain("<depth> depth");
  });

  // A depth the person typed with the request is the depth the work is created
  // at, whichever approval runs: the engine keeps it with the request, so it does
  // not rest on the agent carrying it to the approval.
  function rawNext(proj: string, args: string[]): Record<string, unknown> {
    const res = runOrchestrateNext(ORCH, proj, args, { cwd: proj, env: process.env });
    return JSON.parse(res.out.split("\n").find((entry) => entry.trim().startsWith("{")) ?? "{}") as Record<string, unknown>;
  }
  function composeTyped(proj: string, depth: string): string {
    const d = nextDirective(proj, ["compose", "--depth", depth, TASK]);
    expect(d.message).toContain(`This request carries --depth ${depth}`);
    return /--request ([0-9a-f]{8})/.exec(d.message)?.[1] as string;
  }
  const planAt = (proj: string, depth: string): Validated =>
    validate(proj, { stages: plannedGrid(), scopeSettings: SETTINGS, guardPolicy: "off", depth }, ["--custom"]);
  const changesOf = (echoed: Validated) => echoed.plan_changes as { skip: string[]; add: string[] };

  test("a depth typed with a request straight to compose: an Approve that leaves it off, and the approval the engine names, create at it", () => {
    for (const engineNamed of [false, true]) {
      const proj = installedProject();
      const id = composeTyped(proj, "minimal");
      const echoed = planAt(proj, "comprehensive");
      expect(echoed.creation_depth).toBe("comprehensive");
      const base = echoed.base_scope as string;
      const approved = changesOf(echoed);
      expect(approved.add.length).toBeGreaterThan(0);
      const printed = engineNamed
        ? next(proj, approvalOf(next(proj, ["--scope", base, ...lists({ skip: approved.skip, add: approved.add.slice(1) }), "--request", id])))
        : next(proj, ["--scope", base, ...lists(approved), "--request", id]);
      expect(creationOf(printed), String(engineNamed)).toContain("--depth minimal");
      const created = runCreation(proj, printed);
      expect(created.status, created.out).toBe(0);
      expect(depthOf(stateOf(proj)), String(engineNamed)).toBe(RECORDED.minimal);
    }
  });

  test("a depth typed with the request through the plan question reaches creation from the tailored plan's approval", () => {
    const proj = installedProject();
    const proposal = next(proj, ["--depth", "minimal", TASK]);
    const first = /--propose <plan> --request ([0-9a-f]{8})/.exec(proposal.message)?.[1];
    expect(first, proposal.message).toBeDefined();
    const offer = rawNext(proj, ["--propose", "compose", "--request", first as string]);
    const command = String(offer.compose_command ?? "");
    expect(command, JSON.stringify(offer)).toContain("--depth minimal");
    const dispatch = next(proj, command.split(" next ")[1].split(" ").filter(Boolean));
    expect(dispatch.message).toContain("This request carries --depth minimal");
    const id = /--request ([0-9a-f]{8})/.exec(command)?.[1] as string;
    const echoed = planAt(proj, "comprehensive");
    const approved = changesOf(echoed);
    // The agent left the depth off its Approve.
    const plain = next(proj, ["--scope", echoed.base_scope as string, ...lists(approved), "--request", id]);
    expect(creationOf(plain)).toContain("--depth minimal");
    // The agent typed a list that is not the plan's: the approval the engine names carries it too.
    const step = next(proj, ["--scope", echoed.base_scope as string, ...lists({ skip: approved.skip, add: approved.add.slice(1) }), "--request", id]);
    expect(creationOf(next(proj, approvalOf(step)))).toContain("--depth minimal");
  });

  test("a depth typed with a report-only composition reaches creation from its approval", () => {
    const proj = installedProject();
    const d = nextDirective(proj, ["compose", "--report", "scan.json", "--depth", "minimal"]);
    expect(d.message).toContain("This request carries --depth minimal");
    const entry = /--request ([0-9a-f]{8})/.exec(d.message)?.[1] as string;
    const echoed = validate(proj, { stages: composedGrid(), scopeSettings: STOCK_ON, guardPolicy: "strict", depth: "comprehensive" }, ["--custom", "--report"]);
    expect(echoed.creation_depth).toBe("comprehensive");
    const printed = next(proj, ["--scope", echoed.base_scope as string, ...lists(changesOf(echoed)), "--request", entry, "--", "fix the parser"]);
    expect(printed.kind, printed.message).toBe("print");
    expect(creationOf(printed)).toContain("--depth minimal");
    expect(creationOf(printed)).not.toContain("--depth comprehensive");
    // A list that is not the plan's: the approval the engine names carries it too.
    const approved = changesOf(echoed);
    const other = installedProject();
    const otherEntry = /--request ([0-9a-f]{8})/.exec(nextDirective(other, ["compose", "--report", "scan.json", "--depth", "minimal"]).message)?.[1] as string;
    const otherPlan = validate(other, { stages: composedGrid(), scopeSettings: STOCK_ON, guardPolicy: "strict", depth: "comprehensive" }, ["--custom", "--report"]);
    expect(changesOf(otherPlan)).toEqual(approved);
    const step = next(other, ["--scope", otherPlan.base_scope as string, ...lists({ skip: approved.skip, add: approved.add.filter((slug) => slug !== ADD) }), "--request", otherEntry, "--", "fix the parser"]);
    const named = next(other, approvalOf(step, "fix the parser"));
    expect(creationOf(named)).toContain("--depth minimal");
  });

  test("a depth typed with the request where work exists and none is selected reaches creation from the approval the engine names", () => {
    const proj = installedProject();
    for (const scope of ["poc", "feature"]) {
      const made = runTool(proj, "aidlc-utility.ts", ["intent-create", "--scope", scope]);
      expect(made.status, made.out).toBe(0);
    }
    rmSync(join(proj, "aidlc", "spaces", "default", "intents", "active-intent"), { force: true });
    const ask = rawNext(proj, ["--depth", "minimal", TASK]);
    expect(ask.ask_type, JSON.stringify(ask).slice(0, 300)).toBe("new-work-routing");
    // A separate new piece of work: the plan question, then a plan tailored to it.
    const separate = String(ask.new_intent_command ?? "");
    expect(separate).toContain("--depth minimal");
    const proposal = next(proj, separate.split(" next ")[1].split(" ").filter(Boolean));
    const first = /--propose <plan> --request ([0-9a-f]{8})/.exec(proposal.message)?.[1];
    expect(first, proposal.message).toBeDefined();
    const offer = rawNext(proj, ["--propose", "compose", "--request", first as string]);
    const command = String(offer.compose_command ?? "");
    const dispatch = next(proj, command.split(" next ")[1].split(" ").filter(Boolean));
    expect(dispatch.message).toContain("This request carries --depth minimal");
    const id = /--request ([0-9a-f]{8})/.exec(command)?.[1] as string;
    const echoed = planAt(proj, "comprehensive");
    const approved = changesOf(echoed);
    const step = next(proj, ["--scope", echoed.base_scope as string, ...lists({ skip: approved.skip, add: approved.add.slice(1) }), "--request", id]);
    expect(creationOf(next(proj, approvalOf(step)))).toContain("--depth minimal");
  });

  test("a compose run again for its request without the typed depth still says the request carries it, and its plan line names none", () => {
    const proj = installedProject();
    const id = composeTyped(proj, "minimal");
    const again = nextDirective(proj, ["compose", "--request", id]).message;
    expect(again).toContain("This request carries --depth minimal");
    expect(again).toContain(NO_DEPTH);
    expect(again).not.toContain("<depth> depth");
  });

  test("a depth named at Approve wins over the one typed with the request, and a depth set before the work existed is left for creation", () => {
    const proj = installedProject();
    const id = composeTyped(proj, "minimal");
    const echoed = planAt(proj, "comprehensive");
    const named = next(proj, ["--scope", echoed.base_scope as string, ...lists(changesOf(echoed)), "--depth", "standard", "--request", id]);
    expect(creationOf(named)).toContain("--depth standard");
    expect(creationOf(named)).not.toContain("--depth minimal");

    const kept = installedProject();
    const keptId = composeTyped(kept, "minimal");
    const plan = planAt(kept, "standard");
    // Set with no work selected ("make it comprehensive"), kept by the setter for this request,
    // in a later turn: its record keeps whole seconds, so it is a second after the request.
    Bun.sleepSync(1000);
    recordCeremoniesAtCreation(kept, CHAT, { depth: "comprehensive" }, false);
    const printed = nextInChat(kept, ["--scope", plan.base_scope as string, ...lists(changesOf(plan)), "--request", keptId]);
    expect(creationOf(printed)).not.toContain("--depth");
    const created = runCreation(kept, printed);
    expect(created.status, created.out).toBe(0);
    expect(depthOf(stateOf(kept))).toBe(RECORDED.comprehensive);
  });

  test("a depth typed with the request after one set in the chat is the later word, and the one created", () => {
    const proj = installedProject();
    // Set first, with no work selected ("make the next one comprehensive").
    recordCeremoniesAtCreation(proj, CHAT, { depth: "comprehensive" }, false);
    const id = composeTyped(proj, "minimal");
    const plan = planAt(proj, "standard");
    const printed = nextInChat(proj, ["--scope", plan.base_scope as string, ...lists(changesOf(plan)), "--request", id]);
    expect(creationOf(printed)).toContain("--depth minimal");
    const created = runCreation(proj, printed);
    expect(created.status, created.out).toBe(0);
    expect(depthOf(stateOf(proj))).toBe(RECORDED.minimal);
  });
});
