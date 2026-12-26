// covers: tool:aidlc-init, function:replacedByHookGroup, function:aidlcHookRegistrations
//
// t-earlier-check-rows: a Claude Code project's .claude/settings.json keeps none
// of the four check rows 2.8.0 to 2.11.0 shipped once one row runs those checks.
//
// Each of the four checks before a tool call had a settings.json row of its own
// until 2.11.1 put them behind `guard-tool-call` (HOOK_GROUPS in
// aidlc-command.ts). A refresh that keeps the old rows runs every check twice.
// They are AI-DLC's exactly as it shipped them: event, matcher and command. A
// row that differs in any of these is the person's, also when it runs one of
// AI-DLC's checks, and stays word for word. The rows below are written out, not
// read from the source, because they are what people's files hold.
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256Bytes } from "../../core/tools/aidlc-distribution.ts";
import { REPO_ROOT } from "../harness/fixtures.ts";
import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS, NATIVE_STARTUP_TIMEOUT_MS, remainingOperationTimeoutMs } from "../harness/test-budget.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const INIT = join(REPO_ROOT, "core", "tools", "aidlc-init.ts");
const RELEASE = join(REPO_ROOT, "dist-release", "claude");

type HookGroup = { matcher?: string; hooks: Array<{ type: string; command: string; timeout?: number }> };
type Hooks = Record<string, HookGroup[]>;
const READS = "Read|NotebookRead|Edit|MultiEdit|Write|NotebookEdit|LS|Glob|Grep|Bash";
const WRITES = "Edit|MultiEdit|Write|NotebookEdit|Bash|Task|Agent";
const CHECKS = ["state-transition-guard", "reviewer-scope", "review-freeze", "plan-approval-guard"];
type Row = (name: string) => HookGroup["hooks"][number];
const native: Row = (name) => ({ type: "command", command: `aidlc engine hook ${name}` });
// 2.11.0 gave every row a timeout.
const timed: Row = (name) => ({ ...native(name), timeout: 1800 });
const copied: Row = (name) => ({
  type: "command",
  command: `bun "$CLAUDE_PROJECT_DIR/.claude/tools/aidlc.ts" engine hook ${name}`,
});
const earlierRows = (row: Row): HookGroup[] => [
  { matcher: READS, hooks: CHECKS.slice(0, 3).map(row) },
  { matcher: WRITES, hooks: [row(CHECKS[3])] },
];

const temporary: string[] = [];
afterAll(() => {
  for (const path of temporary) rmSync(path, { recursive: true, force: true });
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
function temp(name: string): string {
  const path = mkdtempSync(join(realpathSync(tmpdir()), `aidlc-earlier-rows-${name}-`));
  temporary.push(path);
  return path;
}

const settingsOf = (project: string) => join(project, ".claude", "settings.json");
const recordOf = (project: string) => join(project, ".claude", "tools", "data", "aidlc-manifest.json");
const read = (path: string) => JSON.parse(readFileSync(path, "utf-8"));
const write = (path: string, value: unknown) => writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
const hooksOf = (project: string) => read(settingsOf(project)).hooks as Hooks;
const setHooks = (project: string, hooks: Hooks) =>
  write(settingsOf(project), { ...read(settingsOf(project)), hooks });
const merged = (hooks: Hooks, extra: Hooks): Hooks => {
  const all: Hooks = { ...hooks };
  for (const [event, groups] of Object.entries(extra)) all[event] = [...(all[event] ?? []), ...groups];
  return all;
};
const withoutCombinedRow = (hooks: Hooks): HookGroup[] =>
  hooks.PreToolUse.filter((group) => !group.hooks.some((hook) => hook.command.endsWith(" guard-tool-call")));

// The project's own AI-DLC command, on a machine whose folders are all empty.
function config(project: string, source = RELEASE): string {
  const machine = temp("machine");
  const r = spawnSync(process.execPath, [
    INIT, "config", "--project-dir", project, "--from", source, "--harness", "claude", "--mcp", "defaults", "--yes",
  ], {
    cwd: project,
    encoding: "utf-8",
    env: {
      ...process.env,
      AIDLC_RUNTIME_ROOT: join(REPO_ROOT, "dist-release"),
      AIDLC_INSTALL_ROOT: join(machine, "share", "aidlc"),
      AIDLC_BIN_DIR: join(machine, "bin"),
      CLAUDE_CONFIG_DIR: join(machine, "claude"),
      AIDLC_MANAGED_SETTINGS_PATH: join(machine, "managed-settings.json"),
    },
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  const out = `${r.stdout ?? ""}${r.stderr ?? ""}`;
  expect(r.status, out).toBe(0);
  return out;
}

// One project set up with this release; each case works on its own copy.
let ready = "";
beforeAll(() => {
  ready = temp("ready");
  mkdirSync(join(ready, ".git"));
  config(ready);
}, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
function setUp(): { project: string; shipped: Hooks } {
  const project = temp("project");
  cpSync(ready, project, { recursive: true });
  return { project, shipped: hooksOf(project) };
}

// Each kind leaves its settings.json and install record as the releases before this one did.
const kinds: Record<string, (project: string, shipped: Hooks, own: Hooks) => void> = {
  // The four rows are that release's own, under one hash for all its hooks.
  "set up before 2.11.0": (project, shipped, own) => {
    const hooks: Hooks = { ...shipped, PreToolUse: [...withoutCombinedRow(shipped), ...earlierRows(native)] };
    const record = read(recordOf(project));
    const entries = record.entries[".claude/settings.json"];
    for (const key of Object.keys(entries)) if (key.startsWith("hooksAidlc")) delete entries[key];
    entries.hooks = sha256Bytes(canonical(hooks));
    write(recordOf(project), record);
    setHooks(project, merged(hooks, own));
  },
  // 2.11.1 to 2.12.0 wrote a new record and left the four rows behind the one that replaced them.
  "refreshed since by a release that kept them": (project, shipped, own) =>
    setHooks(project, merged(merged(shipped, { PreToolUse: earlierRows(native) }), own)),
  "refreshed since on the copy channel": (project, shipped, own) =>
    setHooks(project, merged(merged(shipped, { PreToolUse: earlierRows(copied) }), own)),
};
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object).sort().map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

describe("t-earlier-check-rows", () => {
  for (const [kind, make] of Object.entries(kinds)) {
    test(`${kind}: each check is registered once, and nothing says a row had been changed`, () => {
      const { project, shipped } = setUp();
      const own: Hooks = { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "echo mine" }] }] };
      make(project, shipped, own);

      const said = config(project);
      expect(hooksOf(project)).toEqual(merged(shipped, own));
      expect(said).not.toContain("had been changed");

      const settled = readFileSync(settingsOf(project), "utf-8");
      expect(config(project)).not.toContain("Note:");
      expect(readFileSync(settingsOf(project), "utf-8")).toBe(settled);
    });

    test(`${kind}: a row the person wrote stays, also one that runs AI-DLC's own check`, () => {
      const { project, shipped } = setUp();
      const own: Hooks = {
        PreToolUse: [
          // AI-DLC's check, for the tools the person chose.
          { matcher: "mcp__files__write_file", hooks: [native("review-freeze")] },
          { matcher: "Bash", hooks: [native("plan-approval-guard")] },
          { matcher: READS, hooks: [native("plan-approval-guard")] },
          { hooks: [native("reviewer-scope")] },
          // Commands that only read like AI-DLC's, for the tools its rows named.
          {
            matcher: READS,
            hooks: [
              "team-aidlc engine hook reviewer-scope",
              "aidlc engine hook reviewer-scope && team-audit",
              "aidlc engine hook reviewer-scope --strict",
              'bun "$CLAUDE_PROJECT_DIR/team/aidlc.ts" engine hook reviewer-scope',
              'bun "$CLAUDE_PROJECT_DIR/.claude/hooks/team-reviewer-scope.ts"',
            ].map((command) => ({ type: "command", command })),
          },
        ],
        PostToolUse: [{ matcher: READS, hooks: [native("state-transition-guard")] }],
      };
      make(project, shipped, own);

      const said = config(project);
      const after = hooksOf(project);
      // First that nothing of the person's is gone, then that nothing else is left.
      for (const [event, groups] of Object.entries(own)) {
        for (const group of groups) expect(after[event]).toContainEqual(group);
      }
      expect(after).toEqual(merged(shipped, own));
      expect(said).not.toContain("had been changed");
    });
  }

  test("a changed AI-DLC row is still said, once, when the four rows are there too", () => {
    const { project, shipped } = setUp();
    const moved = shipped.PreToolUse.map((group) =>
      group.hooks.some((hook) => hook.command.endsWith(" guard-tool-call")) ? { ...group, matcher: "Bash" } : group
    );
    setHooks(project, { ...shipped, PreToolUse: [...moved, ...earlierRows(native)] });
    expect(config(project).match(/they had been changed/g)).toHaveLength(1);
    expect(hooksOf(project)).toEqual(shipped);
  });

  test("the person's own command inside one of the four rows stays, with its matcher", () => {
    const { project, shipped } = setUp();
    const [reads, writes] = earlierRows(timed);
    const mine = { type: "command", command: "echo mine", timeout: 5 };
    setHooks(project, merged(shipped, { PreToolUse: [{ ...reads, hooks: [...reads.hooks, mine] }, writes] }));
    config(project);
    expect(hooksOf(project)).toEqual(merged(shipped, { PreToolUse: [{ matcher: READS, hooks: [mine] }] }));
  });

  test("a copied project with no install record is cleaned too", () => {
    const { project, shipped } = setUp();
    kinds["refreshed since on the copy channel"](project, shipped, {});
    rmSync(recordOf(project));
    expect(config(project)).not.toContain("had been changed");
    expect(hooksOf(project)).toEqual(shipped);
  });

  test("a release that ships the four rows itself, as a pinned one does, keeps each of them once", () => {
    const { project, shipped } = setUp();
    const source = temp("release");
    cpSync(RELEASE, source, { recursive: true });
    const hooks: Hooks = { ...shipped, PreToolUse: [...withoutCombinedRow(shipped), ...earlierRows(timed)] };
    setHooks(source, hooks);
    for (let pass = 0; pass < 2; pass++) {
      config(project, source);
      expect(hooksOf(project)).toEqual(hooks);
    }
  });
});
