// covers: hook:aidlc-state-transition-guard, function:delegatedPowerShellCommand, subcommand:aidlc-state(lifecycle-owner-guard), file:hooks/aidlc-kiro-adapter.ts
//
// The state CLI owns the rule that only the engine changes a stage's status, in
// every spelling; the hook keeps runtime integrity and a helper's lifecycle and
// routing commands.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import * as ts from "typescript";
import {
  DELEGATE_ADMITTED_VERBS,
  DELEGATE_ROLE_ADMITTED_VERBS,
  DELEGATED_STATE_MUTATIONS,
  delegatedLifecycleCommand,
  delegatedPowerShellCommand,
  isLifecycleBoundaryCommand,
} from "../../dist/claude/.claude/hooks/aidlc-state-transition-guard.ts";
import { violatesRuntimeIntegrity } from "../../dist/claude/.claude/hooks/runtime-integrity.ts";
import { resolveAction, ROUTES } from "../../dist/claude/.claude/tools/aidlc.ts";
import {
  ENGINE_OWNED_STATE_TRANSITIONS,
  MESSAGE_FILL,
  MESSAGE_SLOT,
  PERSON_ASKED_SKIP_REASON,
  UTILITY_COMMANDS,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { RECORDABLE_PROJECT_BYPASSES } from "../../dist/claude/.claude/tools/aidlc-settings.ts";
import { projectDirArgument } from "../../dist/claude/.claude/tools/aidlc-recorded-switches.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import {
  cleanupTestProject,
  createOrchestrationTestProject,
  createTestProject,
  FIXTURES_DIR,
  seededStateFile,
  seededAuditShard,
  seedAuditFile,
  seedStateFile,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO_ROOT = join(import.meta.dir, "..", "..");
const HOOK = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "hooks",
  "aidlc-state-transition-guard.ts",
);
const STATE = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "tools",
  "aidlc-state.ts",
);
const ORCHESTRATE = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "tools",
  "aidlc-orchestrate.ts",
);
const UTILITY = join(
  REPO_ROOT,
  "dist",
  "claude",
  ".claude",
  "tools",
  "aidlc-utility.ts",
);
const DISPATCHER = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc.ts");
const ENGINE_OWNED = [
  "set",
  "checkbox",
  "advance",
  "finalize",
  "complete-workflow",
  "gate-start",
  "approve",
  "reject",
  "revise",
  "skip",
  "park",
  "refresh-unit-progress",
  "sync-unit-scope-stage",
  "fold-unit-merge",
] as const;
const STAGES_ROOT = join(REPO_ROOT, "core", "aidlc-common", "stages");
const NON_INITIALIZATION_STAGES = [
  "ideation",
  "inception",
  "construction",
  "operation",
].flatMap((phase) =>
  readdirSync(join(STAGES_ROOT, phase))
    .filter((name) => name.endsWith(".md"))
    .map((name) => join(STAGES_ROOT, phase, name))
).sort();
const DIRECT_LIFECYCLE_VERB = new RegExp(
  String.raw`aidlc-state\.ts\s+(?:${ENGINE_OWNED.join("|")})(?=\s|$)`,
);
const DIRECT_CHECKBOX_COMPLETION =
  /\b(?:mark|update)\b[^\n]*`\[x\]`[^\n]*\bcomplete(?:d)?\b/i;
const DIRECT_STATE_HEADING = /^### Step \d+: .*Update State\b/m;
const DIRECT_PHASE_BOOKKEEPING =
  /\b(?:update|set)\s+(?:the\s+)?Lifecycle Phase\b|\bmark\s+(?:IDEATION|INCEPTION|CONSTRUCTION|OPERATION)\s+phase\s+(?:as\s+)?complete\b/i;

const projects: string[] = [];
afterAll(() => {
  for (const project of projects) cleanupTestProject(project);
});

function unownedEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  delete env.AIDLC_STATE_TRANSITION_OWNER;
  delete env.AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS;
  return env;
}

describe("t242 state-transition ownership guard", () => {
  test("one set names the stage-status verbs only the engine runs, and every reader takes it", () => {
    expect([...ENGINE_OWNED_STATE_TRANSITIONS]).toEqual([...ENGINE_OWNED]);
    for (const verb of ENGINE_OWNED) {
      expect(DELEGATED_STATE_MUTATIONS.has(verb), verb).toBe(true);
      expect(delegatedLifecycleCommand(`bun .claude/tools/aidlc-state.ts ${verb} fixture`), verb)
        .toBe(`aidlc-state.ts ${verb}`);
      expect(
        isLifecycleBoundaryCommand(
          `cd /tmp && env AIDLC_TEST=1 bun run ".claude/tools/aidlc-state.ts" ${verb} fixture`,
        ),
        verb,
      ).toBe(true);
      expect(isLifecycleBoundaryCommand(`/opt/aidlc/bin/aidlc engine state ${verb} fixture`), verb)
        .toBe(true);
      expect(isLifecycleBoundaryCommand(`aidlc state ${verb} fixture`), verb).toBe(false);
    }
  });

  test("read/config/recovery verbs and command text passed to echo or rg are not lifecycle boundaries", () => {
    for (const verb of [
      "get",
      "set-skeleton-stance",
      "set-construction-iteration",
      "count",
      "resume",
      "acknowledge-compaction",
      "reuse-artifact",
      "lookup",
      "practices-event",
      "practices-promote",
      "fork",
      "merge",
      "unpark",
    ]) {
      expect(
        isLifecycleBoundaryCommand(
          `bun .claude/tools/aidlc-state.ts ${verb} fixture`,
        ),
      ).toBe(false);
    }
    for (const command of [
      "echo bun .claude/tools/aidlc-state.ts approve feasibility",
      "rg bun .claude/tools/aidlc-state.ts reject docs/",
      "printf '%s' 'bun .claude/tools/aidlc-state.ts advance feasibility'",
      "echo 'example; bun .claude/tools/aidlc-state.ts approve feasibility'",
      "rg 'aidlc-state\\.ts (approve|reject)' .",
      "cat <<'EOF'\nbun .claude/tools/aidlc-state.ts approve feasibility\nEOF",
      "payload='first line\nbun .claude/tools/aidlc-state.ts reject feasibility\nlast line'",
      "run_transition() {\n  bun .claude/tools/aidlc-state.ts advance feasibility\n}",
      "function run_transition {\n  bun .claude/tools/aidlc-state.ts skip feasibility\n}",
      "echo aidlc state approve feasibility",
      "printf '%s' 'aidlc engine state reject feasibility'",
      "cat <<'EOF'\naidlc state advance feasibility\nEOF",
    ]) {
      expect(isLifecycleBoundaryCommand(command), command).toBe(false);
    }
  });

  test("lifecycle detection distinguishes quoted prose from executable command substitution", () => {
    expect(
      isLifecycleBoundaryCommand(
        `echo "example; bun .claude/tools/aidlc-orchestrate.ts report --stage feasibility --result completed"`,
      ),
    ).toBe(false);
    expect(
      isLifecycleBoundaryCommand(
        `result="$(bun .claude/tools/aidlc-orchestrate.ts report --stage feasibility --result completed)"`,
      ),
    ).toBe(true);
    for (const command of [
      "aidlc engine orchestrate report --stage feasibility --result completed",
      "aidlc engine state approve feasibility",
      "aidlc engine jump execute --target application-design",
      "aidlc engine jump reopen --target nfr-design --units beta",
      "bun .claude/tools/aidlc-jump.ts reopen --target nfr-design --units beta",
      "/opt/aidlc/bin/aidlc engine orchestrate park",
    ]) {
      expect(isLifecycleBoundaryCommand(command), command).toBe(true);
    }
    expect(isLifecycleBoundaryCommand("echo aidlc report --result completed")).toBe(false);
  });

  test("delegated agents cannot invoke workflow lifecycle or routing entrypoints", () => {
    for (const [command, expected] of [
      ["bun .claude/tools/aidlc-orchestrate.ts next --resume", "aidlc-orchestrate.ts next"],
      [
        "bun .claude/tools/aidlc-orchestrate.ts report --result resumed --user-input 1",
        "aidlc-orchestrate.ts report",
      ],
      ["bun .claude/tools/aidlc-orchestrate.ts park", "aidlc-orchestrate.ts park"],
      [
        "bun .claude/tools/aidlc-orchestrate.ts continue steering-token",
        "aidlc-orchestrate.ts continue",
      ],
      ["bun .claude/tools/aidlc-state.ts unpark", "aidlc-state.ts unpark"],
      [
        "bun .claude/tools/aidlc-state.ts set-construction-execution swarm",
        "aidlc-state.ts set-construction-execution",
      ],
      [
        "bun .claude/tools/aidlc-state.ts unit complete --stage code-generation --unit u1",
        "aidlc-state.ts unit",
      ],
      [
        "bun .claude/tools/aidlc-jump.ts execute --target requirements-analysis",
        "aidlc-jump.ts execute",
      ],
      [
        "bun .claude/tools/aidlc-jump.ts reopen --target nfr-design --units beta",
        "aidlc-jump.ts reopen",
      ],
      [
        "bun .claude/tools/aidlc-utility.ts recompose --add user-stories",
        "aidlc-utility.ts recompose",
      ],
      [
        'bash -lc "bun .claude/tools/aidlc-orchestrate.ts next --resume"',
        "aidlc-orchestrate.ts next",
      ],
      [
        'sh -c "bun .claude/tools/aidlc-state.ts unpark"',
        "aidlc-state.ts unpark",
      ],
      [
        'bash --noprofile -e -c "bun .claude/tools/aidlc-orchestrate.ts next --resume"',
        "aidlc-orchestrate.ts next",
      ],
      [
        'zsh -o NO_RCS -c "bun .claude/tools/aidlc-state.ts unpark"',
        "aidlc-state.ts unpark",
      ],
      [
        'dash -c "bun .claude/tools/aidlc-orchestrate.ts continue steering-token"',
        "aidlc-orchestrate.ts continue",
      ],
      [
        "bun .claude/tools/aidlc-orchestrate.ts --project-dir /tmp next --resume",
        "aidlc-orchestrate.ts next",
      ],
      [
        "bun .claude/tools/aidlc-state.ts --project-dir /tmp unpark",
        "aidlc-state.ts unpark",
      ],
      [">/tmp/aidlc-output aidlc next --resume", "aidlc next"],
      ["AIDLC_TEST=1 >/tmp/aidlc-output aidlc next --resume", "aidlc next"],
      ["if aidlc next --resume; then :; fi", "aidlc next"],
      [
        "while bun .claude/tools/aidlc-state.ts unpark; do :; done",
        "aidlc-state.ts unpark",
      ],
      [
        "bun --silent .claude/tools/aidlc-state.ts unpark",
        "aidlc-state.ts unpark",
      ],
      ["f(){ aidlc next --resume; }; f", "aidlc next"],
      ['eval "aidlc next --resume"', "aidlc next"],
      ['env -S "aidlc next --resume"', "aidlc next"],
      ['env -S"aidlc next --resume"', "aidlc next"],
      ['env --split-string="aidlc next --resume"', "aidlc next"],
      ["env env aidlc next --resume", "aidlc next"],
      ["command env env aidlc next --resume", "aidlc next"],
      ["env --block-signal env aidlc next --resume", "aidlc next"],
      ["env --list-signal-handling aidlc next --resume", "aidlc next"],
      ["env -P >out /usr/bin aidlc next --resume", "aidlc next"],
      ["nice aidlc next --resume", "aidlc next"],
      ["nohup aidlc next --resume", "aidlc next"],
      ["env >out aidlc next --resume", "aidlc next"],
      ["env -u >out PATH aidlc next --resume", "aidlc next"],
      ['env -S >out "aidlc next --resume"', "aidlc next"],
      ["nice >out aidlc next --resume", "aidlc next"],
      ["nice -n >out 5 aidlc next --resume", "aidlc next"],
      ["nohup 2>/dev/null aidlc next --resume", "aidlc next"],
      ["exec -a >out aidlc-alias aidlc next --resume", "aidlc next"],
      ['eval -- "aidlc next --resume"', "aidlc next"],
      ["time -p aidlc next --resume", "aidlc next"],
      ["bash -c $'aidlc next --resume'", "aidlc next"],
      ["aidlc \\\nnext --resume", "aidlc next"],
      ["bun .claude/tools/aidlc.ts --resume", "aidlc.ts --resume"],
      [
        "bun .claude/tools/aidlc.ts --project-dir /tmp next --resume",
        "aidlc.ts next",
      ],
      [
        "bun .claude/tools/aidlc.ts intent other-intent",
        "aidlc.ts intent other-intent",
      ],
      [
        "bun .claude/tools/aidlc.ts space other-space",
        "aidlc.ts space other-space",
      ],
      [
        "bun .claude/tools/aidlc.ts intent switch other-intent",
        "aidlc.ts intent switch",
      ],
      ["bun .claude/tools/aidlc.ts intent create", "aidlc.ts intent create"],
      [
        "bun .claude/tools/aidlc.ts intent archive other-intent --reason done",
        "aidlc.ts intent archive",
      ],
      [
        "bun .claude/tools/aidlc-utility.ts intent unarchive other-intent",
        "aidlc-utility.ts intent unarchive",
      ],
      ["aidlc intent archive other-intent", "aidlc intent archive"],
      [
        "bun .claude/tools/aidlc-utility.ts intent delete other-intent",
        "aidlc-utility.ts intent delete",
      ],
      [
        "bun .claude/tools/aidlc.ts intent delete other-intent --yes",
        "aidlc.ts intent delete",
      ],
      ["aidlc intent delete other-intent", "aidlc intent delete"],
      [
        "bun .claude/tools/aidlc.ts space create other-space",
        "aidlc.ts space create",
      ],
      [
        "bun .claude/tools/aidlc-utility.ts intent other-intent",
        "aidlc-utility.ts intent other-intent",
      ],
      [
        "bun .claude/tools/aidlc-utility.ts space other-space",
        "aidlc-utility.ts space other-space",
      ],
      [
        "bun .claude/tools/aidlc-utility.ts --project-dir /tmp space-create other-space",
        "aidlc-utility.ts space-create",
      ],
      [
        "bun .claude/tools/aidlc.ts engine intent create --scope feature",
        "aidlc.ts engine intent create",
      ],
      ["aidlc next --resume", "aidlc next"],
      ["aidlc continue steering-token", "aidlc continue"],
      ["aidlc report --result resumed --user-input 1", "aidlc report"],
      ["aidlc state unpark", "aidlc state unpark"],
      ["aidlc engine state set-construction-checkpoints disabled", "aidlc engine state set-construction-checkpoints"],
      ["aidlc engine state sync-unit-scope-stage --stage code-generation", "aidlc engine state sync-unit-scope-stage"],
      ["aidlc engine state init --scope feature", "aidlc engine state init"],
      ["bun .claude/tools/aidlc-utility.ts reclassify --type existing", "aidlc-utility.ts reclassify"],
      ["aidlc engine workspace reclassify --type existing", "aidlc engine workspace reclassify"],
      ["bun .claude/tools/aidlc-utility.ts select-plugins test-pro", "aidlc-utility.ts select-plugins"],
      ["bun .claude/tools/aidlc-unit.ts gate u1 --decision approve", "aidlc-unit.ts gate"],
      ["bun .claude/tools/aidlc-unit.ts land u1", "aidlc-unit.ts land"],
      ["aidlc unit pin u1", "aidlc unit pin"],
      // The lead's sign-off setting is the lead's own word, as the approval rhythm's setter is.
      ["bun .claude/tools/aidlc-unit.ts lead-sign-off off", "aidlc-unit.ts lead-sign-off"],
      ["aidlc unit lead-sign-off off", "aidlc unit lead-sign-off"],
      ["bun .claude/tools/aidlc-utility.ts claim u1", "aidlc-utility.ts claim"],
      ["bun .claude/tools/aidlc-bolt.ts set-autonomy --mode gated", "aidlc-bolt.ts set-autonomy"],
      ["bun .claude/tools/aidlc-swarm.ts finalize", "aidlc-swarm.ts finalize"],
      ["bun .claude/tools/aidlc-log.ts link --stage x", "aidlc-log.ts link"],
      ["bun .claude/tools/aidlc-learnings.ts persist", "aidlc-learnings.ts persist"],
      ["bun .claude/tools/aidlc-runtime.ts fragment-merge", "aidlc-runtime.ts fragment-merge"],
      ["bun .claude/tools/aidlc-testing-posture.ts fingerprint --unit u1", "aidlc-testing-posture.ts fingerprint"],
      ["bun .claude/tools/aidlc-plugin.ts sync", "aidlc-plugin.ts sync"],
      ["bun .claude/tools/aidlc-utility.ts set-status x", "aidlc-utility.ts set-status"],
      ["aidlc engine state set-status x", "aidlc engine state set-status"],
      ["aidlc engine bolt hold-merge u1", "aidlc engine bolt hold-merge"],
      ["bun .claude/tools/aidlc-utility.ts upgrade", "aidlc-utility.ts upgrade"],
      ["aidlc engine plugin sync", "aidlc engine plugin sync"],
      // A flag before the verb, read the way each script reads it.
      ["bun .claude/tools/aidlc-swarm.ts --batch 1 finalize", "aidlc-swarm.ts finalize"],
      ["bun .claude/tools/aidlc-testing-posture.ts --json begin", "aidlc-testing-posture.ts begin"],
      ["bun .claude/tools/aidlc-testing-posture.ts --project-dir begin brief", "aidlc-testing-posture.ts begin"],
      ["bun .claude/tools/aidlc-plugin.ts --json x sync", "aidlc-plugin.ts sync"],
      ["bun .claude/tools/aidlc-state.ts --json x unpark", "aidlc-state.ts unpark"],
      // The dispatcher drops its global flags before routing.
      ["aidlc engine intent --json other-intent", "aidlc engine intent other-intent"],
      ["aidlc --quiet space --json create other-space", "aidlc space create"],
      ["aidlc engine plugin select --json test-pro", "aidlc engine plugin select"],
      // The dispatcher's claim and release aliases run the utility's claim and release.
      ["aidlc --claim u1", "aidlc --claim"],
      ["aidlc engine --release u1", "aidlc engine --release"],
      ["bun .claude/tools/aidlc.ts --claim u1", "aidlc.ts --claim"],
      // Purging parked Bolt work.
      ["bun .claude/tools/aidlc-worktree.ts purge --slug u1 --older-than 0", "aidlc-worktree.ts purge"],
      ["bun .claude/tools/aidlc-worktree.ts --project-dir . purge --slug u1", "aidlc-worktree.ts purge"],
      ["aidlc engine worktree --json purge --slug u1", "aidlc engine worktree purge"],
      // The audit fork and merge-back primitives.
      ["bun .claude/tools/aidlc-audit.ts audit-merge --slug u1", "aidlc-audit.ts audit-merge"],
      ["bun .claude/tools/aidlc-audit.ts --project-dir . audit-fork --slug u1", "aidlc-audit.ts audit-fork"],
      ["aidlc engine audit merge --slug u1", "aidlc engine audit merge"],
      // Machine-wide settings: no delegate runs machine-config at all.
      ["bun .claude/tools/aidlc-machine-config.ts global get offline", "aidlc-machine-config.ts"],
      ["bun .claude/tools/aidlc-machine-config.ts global set offline on", "aidlc-machine-config.ts"],
      ["bun .claude/tools/aidlc-machine-config.ts global clear offline", "aidlc-machine-config.ts"],
      ["aidlc system config global set offline on", "aidlc system config global"],
      ["bun .claude/tools/aidlc.ts engine audit fork --slug u1", "aidlc.ts engine audit fork"],
      ["aidlc scope change --scope mvp", "aidlc scope change"],
      ["aidlc config-change --depth comprehensive", "aidlc config-change"],
      ["aidlc intent other-intent", "aidlc intent other-intent"],
      ["aidlc space other-space", "aidlc space other-space"],
      ["aidlc --project-dir /tmp space-create other-space", "aidlc space-create"],
      [
        "cd project && aidlc jump execute --target requirements-analysis",
        "aidlc jump execute",
      ],
      [
        "cd project && aidlc jump reopen --target nfr-design --units beta",
        "aidlc jump reopen",
      ],
      ["env AIDLC_TEST=1 aidlc config set --depth comprehensive", "aidlc config set"],
      [
        'echo "$(bun .claude/tools/aidlc-state.ts unpark)"',
        "aidlc-state.ts unpark",
      ],
      ["result=`aidlc next --resume`", "aidlc next"],
      ["cat <<EOF\n$(aidlc next --resume)\nEOF", "aidlc next"],
      ['sh -c -- "aidlc next --resume"', "aidlc next"],
      ['cmd="aidlc next --resume"; bash -c "$cmd"', "aidlc next"],
      ['cmd=aidlc; "$cmd" next --resume', "aidlc next"],
      [`cmd=aidlc; \${cmd} next --resume`, "aidlc next"],
      [`"\${cmd:-aidlc}" next --resume`, "dynamic executable beyond guard inspection"],
      [
        `bash -c "\${cmd:-aidlc next --resume}"`,
        "dynamic shell command beyond guard inspection",
      ],
      ['c=aidlc; d=$c; "$d" next --resume', "dynamic executable beyond guard inspection"],
    ] as const) {
      expect(delegatedLifecycleCommand(command), command).toBe(expected);
    }
    let nested = "aidlc next --resume";
    for (let i = 0; i < 9; i++) nested = `bash -c ${JSON.stringify(nested)}`;
    expect(delegatedLifecycleCommand(nested)).not.toBeNull();
    expect(DELEGATED_STATE_MUTATIONS.has("unpark")).toBe(true);
    // What the kiro-ide personas are admitted, all or one role, is a real verb of its script and
    // never one this guard refuses with arguments (select-plugins is admitted
    // as its bare query only). A script the dispatcher routes is checked
    // against the verbs it hands that script; the utility against its command
    // list; the rest against a case or command-table entry in their source.
    const routed = new Map<string, Set<string>>();
    for (const route of ROUTES) {
      for (const verb of route.verbs) {
        const action = resolveAction([
          ...(route.namespace === "engine" || route.namespace === "system" ? [route.namespace] : []),
          ...(route.group === "top" ? [] : [route.group]),
          ...verb.split(" "),
        ]);
        if (action.type !== "delegate") continue;
        if (!routed.has(action.tool)) routed.set(action.tool, new Set());
        routed.get(action.tool)?.add(action.args[0] ?? "");
      }
    }
    for (const agent of Object.keys(DELEGATE_ROLE_ADMITTED_VERBS)) {
      expect(existsSync(join(REPO_ROOT, "core", "agents", `${agent}.md`)), agent).toBe(true);
    }
    for (const [file, verbs] of [
      ...Object.entries(DELEGATE_ADMITTED_VERBS),
      ...Object.values(DELEGATE_ROLE_ADMITTED_VERBS).flatMap((own) => Object.entries(own)),
    ]) {
      const source = readFileSync(join(REPO_ROOT, "core", "tools", file), "utf-8");
      for (const verb of verbs) {
        if (file === "aidlc-utility.ts") expect([...UTILITY_COMMANDS] as string[], verb).toContain(verb);
        else if (routed.has(file)) expect([...(routed.get(file) ?? [])], `${file} ${verb}`).toContain(verb);
        else expect(source, `${file} ${verb}`).toMatch(new RegExp(`case "${verb}"|^\\s+"?${verb}"?: `, "m"));
        if (verb === "select-plugins") continue;
        expect(delegatedLifecycleCommand(`bun .claude/tools/${file} ${verb} x`), `${file} ${verb}`).toBeNull();
      }
    }
    // Reads stay open to a delegate.
    for (const read of ["get", "count", "lookup", "resume"]) {
      expect(delegatedLifecycleCommand(`bun .claude/tools/aidlc-state.ts ${read} x`), read).toBeNull();
    }
    for (const read of [
      "bun .claude/tools/aidlc-unit.ts merge-status u1",
      "bun .claude/tools/aidlc-unit.ts status",
      "bun .claude/tools/aidlc-utility.ts select-plugins",
      "aidlc engine plugin select",
      "aidlc engine plugin select --json",
      "aidlc engine intent --json",
      "aidlc engine intent --all other-intent",
      "bun .claude/tools/aidlc-log.ts answers",
      "bun .claude/tools/aidlc-learnings.ts surface",
      "bun .claude/tools/aidlc-runtime.ts read",
      "bun .claude/tools/aidlc-testing-posture.ts brief --unit u1",
      "bun .claude/tools/aidlc-worktree.ts merge u1",
      "bun .claude/tools/aidlc-worktree.ts create --slug u1 --base main",
      "bun .claude/tools/aidlc-worktree.ts discard --slug u1",
      "aidlc engine worktree restore --slug u1",
      "aidlc engine worktree info --slug u1",
      "bun .claude/tools/aidlc-audit.ts history",
      "aidlc engine audit append PRACTICES_SECTION_EMPTY --field Details=x",
      "aidlc engine plugin select --no-color",
    ]) {
      expect(delegatedLifecycleCommand(read), read).toBeNull();
    }
    expect(
      delegatedLifecycleCommand("bun .claude/tools/aidlc-state.ts get 'Current Stage'"),
    ).toBeNull();
    expect(
      delegatedLifecycleCommand("bun .claude/tools/aidlc-orchestrate.ts --help"),
    ).toBeNull();
    for (const command of [
      "bun .claude/tools/aidlc.ts intent",
      "bun .claude/tools/aidlc.ts intent list",
      "bun .claude/tools/aidlc.ts intent --json",
      "bun .claude/tools/aidlc.ts space",
      "bun .claude/tools/aidlc.ts space list",
      "bun .claude/tools/aidlc.ts space help",
      "bun .claude/tools/aidlc-utility.ts intent",
      "bun .claude/tools/aidlc-utility.ts intent list",
      "bun .claude/tools/aidlc-utility.ts intent --json",
      "bun .claude/tools/aidlc-utility.ts space",
      "bun .claude/tools/aidlc-utility.ts space list",
      "bun .claude/tools/aidlc-utility.ts space help",
      "bun .claude/tools/aidlc-utility.ts --project-dir /tmp space list",
      "aidlc intent",
      "aidlc intent list",
      "aidlc intent --json",
      "aidlc space",
      "aidlc space list",
      "aidlc space help",
      "aidlc --project-dir /tmp intent list",
      "echo ok # ; aidlc next --resume",
      "cat <<'EOF'\n$(aidlc next --resume)\nEOF",
      "command -v aidlc next --resume",
      "eval true",
      'eval "echo ok"',
      "env -0 aidlc next --resume",
      "nice --adjustment=bogus aidlc next --resume",
      "nice --help",
      "nohup --version",
    ]) {
      expect(delegatedLifecycleCommand(command), command).toBeNull();
    }
    expect(delegatedLifecycleCommand('bash -c "$unresolved"')).toBe(
      "dynamic shell command beyond guard inspection",
    );
    expect(delegatedLifecycleCommand('"$unresolved" --version')).toBe(
      "dynamic executable beyond guard inspection",
    );
    expect(delegatedLifecycleCommand('eval "$command"')).toBe(
      "dynamic eval shell command beyond guard inspection",
    );
    expect(delegatedLifecycleCommand(String.raw`eval 'printf %s \$HOME'`)).toBe(
      "dynamic eval shell command beyond guard inspection",
    );
    expect(
      delegatedLifecycleCommand("eval \"$(printf 'aidlc next --resume')\""),
    ).toBe(
      "dynamic eval shell command beyond guard inspection",
    );
    expect(delegatedLifecycleCommand(String.raw`env -S 'aidlc\_next --resume'`)).toBe(
      "execution wrapper beyond guard inspection",
    );
    expect(
      delegatedLifecycleCommand(
        "echo 'bun .claude/tools/aidlc-orchestrate.ts next --resume'",
      ),
    ).toBeNull();
    expect(
      delegatedLifecycleCommand(
        'printf %s \'bash -lc "bun .claude/tools/aidlc-orchestrate.ts next --resume"\'',
      ),
    ).toBeNull();
    expect(
      delegatedLifecycleCommand(
        "printf %s '$(aidlc next --resume)'",
      ),
    ).toBeNull();
    expect(
      delegatedLifecycleCommand(
        "echo '`aidlc space other-space`'",
      ),
    ).toBeNull();
  });

  test("the hook blocks delegated lifecycle commands but permits the conductor", () => {
    const command = "bun .claude/tools/aidlc-orchestrate.ts next --resume";
    const delegated = spawnSync(process.execPath, [HOOK], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        agent_type: "aidlc-product-lead-agent",
      }),
      encoding: "utf-8",
      env: unownedEnv(),
    });
    expect(delegated.status).toBe(2);
    expect(delegated.stderr).toContain(
      "only the main workflow session can change stage status or routing",
    );

    const conductor = spawnSync(process.execPath, [HOOK], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
      }),
      encoding: "utf-8",
      env: unownedEnv(),
    });
    expect(conductor.status).toBe(0);
    expect(conductor.stderr).toBe("");
  });

  test("the hook blocks delegated lifecycle commands behind wrappers and literal variables", () => {
    for (const command of [
      "env env aidlc next --resume",
      "command env env aidlc next --resume",
      "nice aidlc next --resume",
      "nohup aidlc next --resume",
      "aidlc scope change --scope mvp",
      "aidlc config-change --depth comprehensive",
      'sh -c -- "aidlc next --resume"',
      'cmd="aidlc next --resume"; bash -c "$cmd"',
      'cmd=aidlc; "$cmd" next --resume',
      `cmd=aidlc; \${cmd} next --resume`,
      `"\${cmd:-aidlc}" next --resume`,
      `bash -c "\${cmd:-aidlc next --resume}"`,
      'c=aidlc; d=$c; "$d" next --resume',
    ]) {
      const delegated = spawnSync(process.execPath, [HOOK], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command },
          agent_type: "aidlc-product-lead-agent",
        }),
        encoding: "utf-8",
        env: unownedEnv(),
      });
      expect(delegated.status, command).toBe(2);
      expect(delegated.stderr, command).toContain(
        "only the main workflow session can change stage status or routing",
      );
    }
  });

  // #4698: Claude Code on Windows runs commands through its PowerShell tool
  // too; the tool-call group hands this guard such a call as Bash marked
  // aidlc_shell "powershell", and the guard reads it as PowerShell reads it.
  test("a delegated PowerShell command is read as PowerShell: engine lifecycle commands are refused, the rest pass", () => {
    for (const [command, expected] of [
      ["aidlc next --resume", "aidlc next"],
      ["AIDLC.CMD next --resume", "aidlc next"],
      ["& 'C:\\Users\\me\\AppData\\Local\\aidlc\\aidlc.cmd' next --resume", "aidlc next"],
      ["$n = 1; aidlc --project-dir C:\\work\\p next --resume", "aidlc next"],
      ["bun .claude\\tools\\AIDLC-ORCHESTRATE.TS report", "aidlc-orchestrate.ts report"],
      ["Write-Output (aidlc next --resume)", "aidlc next"],
      ["if ($true) { aidlc next --resume }", "aidlc next"],
      ["Get-ChildItem | ForEach-Object { aidlc next --resume }", "aidlc next"],
      ["a`idlc next --resume", "aidlc next"],
      [". aidlc next --resume", "aidlc next"],
      ["iex 'aidlc next --resume'", "aidlc next"],
      ['pwsh -NoProfile -ExecutionPolicy Bypass -Command "aidlc next --resume"', "aidlc next"],
      ["powershell aidlc next --resume", "aidlc next"],
      ["cmd /c aidlc next --resume", "aidlc next"],
      ["bash -c 'aidlc next --resume'", "aidlc next"],
      ["& $engine next --resume", "dynamic executable beyond guard inspection"],
      ["& (Get-Command aidlc) next --resume", "dynamic executable beyond guard inspection"],
      ["iex $line", "dynamic shell command beyond guard inspection"],
      ["pwsh -EncodedCommand YQBpAGQAbABjACAAbgBlAHgAdAA=", "encoded shell command beyond guard inspection"],
      ["Start-Process aidlc -ArgumentList next", "execution wrapper beyond guard inspection"],
      ["Set-Alias go aidlc; go next --resume", "execution wrapper beyond guard inspection"],
      ["Set-Item -Path alias:go -Value aidlc; go next --resume", "execution wrapper beyond guard inspection"],
      ['cmd /c"aidlc next --resume"', "aidlc next"],
      ["cmd /c ai^dlc next --resume", "aidlc next"],
      ["Start-Process cmd '/c a^idlc next --resume'", "execution wrapper beyond guard inspection"],
      ["'aidlc next --resume' | iex", "dynamic shell command beyond guard inspection"],
      ["'aidlc next --resume' | pwsh -Command -", "dynamic shell command beyond guard inspection"],
      ["[Diagnostics.Process]::Start('aidlc','next --resume')", "execution wrapper beyond guard inspection"],
      ["[scriptblock]::Create('aidlc next --resume').Invoke()", "execution wrapper beyond guard inspection"],
      ["$ExecutionContext.InvokeCommand.InvokeScript('aidlc next --resume')", "execution wrapper beyond guard inspection"],
      ["$a = @('next','--resume'); aidlc @a", "dynamic executable beyond guard inspection"],
      ["& { aidlc next --resume }", "aidlc next"],
    ] as const) {
      expect(delegatedPowerShellCommand(command), command).toBe(expected);
    }
    for (const command of [
      "aidlc status",
      "bun .claude/tools/aidlc-orchestrate.ts status",
      // A variable is PowerShell's, not a dynamic POSIX executable.
      "$files = Get-ChildItem -Recurse src; Write-Output $files.Count",
      "$env:NODE_ENV = 'test'; bun test",
      "Get-Content aidlc/spaces/default/notes.md | Select-String next",
      "Start-Process notepad",
      "foreach ($f in Get-ChildItem) { Write-Output $f.Name }",
      // A script block written out is read, not refused as a computed name.
      "& { Get-ChildItem src }",
      "$p = 'aidlc/spaces/default/notes.md'; Get-Content $p",
    ]) {
      expect(delegatedPowerShellCommand(command), command).toBeNull();
    }
    // The POSIX reading of Bash commands is unchanged.
    expect(delegatedLifecycleCommand("aidlc next --resume")).toBe("aidlc next");
    expect(delegatedLifecycleCommand("$files = 1")).toBe("dynamic executable beyond guard inspection");
  });

  test("the hook reads a delegated command marked as PowerShell the way PowerShell runs it", () => {
    const run = (command: string, shell?: "powershell") =>
      spawnSync(process.execPath, [HOOK], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command },
          agent_type: "aidlc-product-lead-agent",
          ...(shell ? { aidlc_shell: shell } : {}),
        }),
        encoding: "utf-8",
        env: unownedEnv(),
      });
    const refused = run("& 'C:\\tools\\AIDLC.CMD' next --resume", "powershell");
    expect(refused.status, refused.stderr).toBe(2);
    expect(refused.stderr).toContain("only the main workflow session can change stage status or routing");
    const passed = run("$n = Get-ChildItem; Write-Output $n.Count", "powershell");
    expect(passed.status, passed.stderr).toBe(0);
    expect(passed.stderr).toBe("");
    // Unmarked, the same line keeps the POSIX reading.
    expect(run("$n = Get-ChildItem; Write-Output $n.Count").status).toBe(2);
  });

  test("large heredoc writes stay fast (whitespace-quadratic regression pin)", () => {
    // The hook fires on EVERY Bash call; masked heredoc bodies become long
    // whitespace runs, and a cross-line \s* after the parser's line anchors
    // once made this quadratic (a 5000-line generated-file write cost ~3s per
    // call, enough to trip Kiro's 15s hook timeout on larger files). Pin the
    // scanner prefixes before running the corpus: they must not consume the
    // next possible anchor and rescan its suffix. This detects the historical
    // regex regressions without making runner speed part of the assertion.
    const hook = ts.createSourceFile(
      HOOK, readFileSync(HOOK, "utf-8"), ts.ScriptTarget.Latest, true,
    );
    const patterns = new Map<string, string>();
    for (const statement of hook.statements) {
      if (!ts.isFunctionDeclaration(statement) || !statement.name || !statement.body) continue;
      const functionName = statement.name.text;
      if (!["maskFunctionDefinitions", "isLifecycleBoundaryCommand"].includes(functionName)) continue;
      const visit = (node: ts.Node): void => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) &&
            node.initializer?.kind === ts.SyntaxKind.RegularExpressionLiteral &&
            ["definition", "invocation", "nativeInvocation"].includes(node.name.text)) {
          const literal = node.initializer.getText(hook);
          patterns.set(`${functionName}.${node.name.text}`, literal.slice(1, literal.lastIndexOf("/")));
        }
        ts.forEachChild(node, visit);
      };
      visit(statement.body);
    }
    expect([...patterns.keys()].sort()).toEqual([
      "isLifecycleBoundaryCommand.invocation",
      "isLifecycleBoundaryCommand.nativeInvocation",
      "maskFunctionDefinitions.definition",
    ]);
    for (const [name, source] of patterns) {
      // Extract the first atom after the command-position anchor group. Match
      // both the safe horizontal class and the historical cross-line \s form,
      // then test its semantics rather than snapshotting the complete regex.
      expect(source.startsWith("(?:^|"), name).toBe(true);
      const afterAnchor = source.slice(source.indexOf(")") + 1);
      const whitespace = afterAnchor.match(/^(\[(?:\\.|[^\]\\])*\]|\\s)[*+]/);
      expect(whitespace, `${name}: anchored whitespace atom`).not.toBeNull();
      // `$` also matches before a final newline; require the actual end.
      const whitespacePattern = new RegExp(`^(?:${whitespace![0]})(?![\\s\\S])`);
      expect(whitespacePattern.test(" \t"), name).toBe(true);
      for (const newline of ["\n", "\r\n"]) {
        expect(whitespacePattern.test(newline), `${name}: cannot consume another line anchor`).toBe(false);
      }
      if (name.endsWith(".definition")) continue;

      // Only the unquoted executable prefix is restricted: quoted path
      // alternatives may legitimately contain shell metacharacters.
      const executable = name.endsWith(".nativeInvocation")
        ? String.raw`aidlc(?:\.exe)?)[ \t]+engine`
        : String.raw`\/)?bun`;
      const executableAt = source.lastIndexOf(executable);
      expect(executableAt, `${name}: unquoted executable prefix`).toBeGreaterThan(0);
      const prefix = source.slice(0, executableAt).match(/(\[(?:\\.|[^\]\\])*\])[*+]$/);
      expect(prefix, `${name}: unquoted path character class`).not.toBeNull();
      const pathCharacter = new RegExp(`^(?:${prefix![1]})(?![\\s\\S])`);
      for (const ordinary of ["a", "/", ".", "_", "-"]) {
        expect(pathCharacter.test(ordinary), `${name}: ordinary path text`).toBe(true);
      }
      for (const anchor of ["{", "(", "\n"]) {
        expect(pathCharacter.test(anchor), `${name}: cannot rescan a delimiter run`).toBe(false);
      }
    }

    const body = Array.from(
      { length: 5000 },
      (_, i) => `  const line${i} = compute(${i}); // generated filler`,
    ).join("\n");
    const closed = `cat > generated.ts <<'EOF'\n${body}\nEOF`;
    const unterminated = `cat > generated.ts <<'EOF'\n${
      Array.from({ length: 50000 }, () => "x".repeat(60)).join("\n")
    }\n`;
    for (const [label, command, verdict] of [
      ["closed-5000-line", closed, false],
      ["unterminated-50k-line", unterminated, false],
      [
        "closed-5000-line-then-real-call",
        `${closed}\nbun .claude/tools/aidlc-state.ts approve feasibility`,
        true,
      ],
      // Runs of { or ( are runs of invocation-anchor positions; a path-prefix
      // class that can consume them rescans the remainder from every anchor -
      // quadratic even with the heredoc fix in place (a 160k brace argument
      // once cost ~42s, past Kiro's 15s hook cap).
      [
        "160k-brace-run-single-line",
        `git commit -m ${"{".repeat(160000)}`,
        false,
      ],
      [
        "160k-paren-run-then-real-call",
        `${"(".repeat(160000)}\nbun .claude/tools/aidlc-state.ts approve feasibility`,
        true,
      ],
    ] as const) {
      // Keep every original adversarial input and verdict alongside the
      // deterministic prefix checks above.
      expect(isLifecycleBoundaryCommand(command), label).toBe(verdict);
    }
  });

  test("runtime integrity refuses direct hook invocation and harness control assignments", () => {
    const env = unownedEnv();
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    for (const command of [
      `printf '%s' '{"hook_event_name":"UserPromptSubmit","session_id":"chosen","prompt":"/aidlc --guard-policy off"}' | bun .claude/hooks/aidlc-record-human-turn.ts`,
      "bun .claude/tools/aidlc.ts engine hook record-human-turn",
      'bun ".claude/tools/aidlc.ts" engine hook record-human-turn',
      "aidlc engine hook record-human-turn",
      "aidlc --quiet engine hook record-human-turn",
      "bun .kiro/tools/aidlc.ts engine adapter kiro-ide record-human-turn",
      "aidlc engine adapter kiro-ide record-human-turn",
      'aidlc "engine" adapter codex record-human-turn',
      "aidlc --project-dir . engine adapter cursor record-human-turn",
      // A computed route word could expand to hook or adapter, so it fails closed.
      "A=adapter; aidlc engine $A kiro-ide record-human-turn",
      `aidlc engine \${A} kiro-ide record-human-turn`,
      'aidlc engine "$A" kiro-ide record-human-turn',
      "aidlc engine $(printf adapter) kiro-ide record-human-turn",
      "aidlc engine `printf hook` record-human-turn",
      "aidlc engine $'adapter' kiro-ide record-human-turn",
      "aidlc --quiet $E adapter kiro-ide record-human-turn",
      "bun .kiro/tools/aidlc.ts engine $A kiro-ide record-human-turn",
      "AIDLC_INTERNAL_HUMAN_TURN_TOKEN=forged bun .claude/tools/aidlc.ts --internal-aidlc-record-human-turn .claude/hooks/aidlc-record-human-turn.ts",
      "bun .kiro/hooks/aidlc-kiro-adapter.ts record-human-turn",
      "bun .codex/hooks/aidlc-codex-adapter.ts record-human-turn",
      "bun .aidlc/hooks/aidlc-copilot-adapter.ts record-human-turn",
      "bun .cursor/hooks/aidlc-cursor-adapter.ts record-human-turn",
      "AIDLC_SESSION_OVERRIDE=abc bun .claude/tools/aidlc-utility.ts config-change --guard-policy off",
      "env AIDLC_SKIP_HUMAN_PRESENCE_GUARD=1 bun .claude/tools/aidlc-utility.ts config-change --guard-policy off",
      "export AIDLC_SESSION_OVERRIDE_SOURCE=hook",
      "AIDLC_UNATTENDED=0 bun .claude/tools/aidlc-utility.ts config-change --guard-policy off",
      "export AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS=1",
      "env AIDLC_STATE_TRANSITION_OWNER=orchestrate bun .claude/tools/aidlc-state.ts approve feasibility",
    ]) {
      const r = spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command },
        }),
        encoding: "utf-8",
        env,
      });
      expect(r.status, command).toBe(2);
      expect(r.stdout, command).toBe("");
      expect(r.stderr, command).toContain("AIDLC runtime records and hooks belong to the harness");
    }
  });

  // The dispatcher runs its internal human-turn entry only as its first
  // argument; the same token among the person's words runs nothing.
  test("runtime integrity reads the internal human-turn entry and the route where the dispatcher reads them", () => {
    const project = createTestProject();
    projects.push(project);
    const refused = (command: string) => violatesRuntimeIntegrity({ cwd: project, tool_name: "Bash", tool_input: { command } });
    expect(refused("aidlc engine orchestrate next -- add an --internal-aidlc-record-human-turn option")).toBe(false);
    expect(refused("aidlc --internal-aidlc-record-human-turn .claude/hooks/aidlc-record-human-turn.ts")).toBe(true);
    // Bun drops a `--` right after the script, so the dispatcher's first argument is the one after it.
    expect(refused("bun .claude/tools/aidlc.ts -- --internal-aidlc-record-human-turn .claude/hooks/aidlc-record-human-turn.ts")).toBe(true);
    expect(refused("bun .claude/tools/aidlc.ts -- engine hook record-human-turn")).toBe(true);
    expect(refused("aidlc -- engine hook record-human-turn")).toBe(true);
  });

  // Each step of the issue report is one AI-DLC command, `aidlc engine issue-report <step>`, in every spelling a
  // harness hands it, and the whole tool-call group lets it through as Claude Code hands it. The skill's old line,
  // which ran a script with the program as Bun, stays refused.
  test("the issue report's steps pass the tool-call guard as each harness hands them; the old script line stays refused", () => {
    const project = createTestProject();
    projects.push(project);
    const out = `${project}/aidlc/diagnostics/issue-reports/20261130-010203`;
    const call = (command: string, shell?: "powershell") =>
      violatesRuntimeIntegrity({ cwd: project, tool_name: "Bash", tool_input: { command }, ...(shell ? { aidlc_shell: shell } : {}) } as never);
    const posix = [
      `aidlc engine issue-report collect --project '${project}'`,
      `aidlc engine issue-report collect --project "${project}"`,
      `aidlc engine issue-report collect --project "${project}" --since 2026-10-17T08:00:00Z --until 2026-10-17T12:00:00Z`,
      `aidlc engine issue-report set-version --out "${out}" --tool claude`,
      `aidlc engine issue-report hide --out "${out}" --everywhere`,
      `aidlc engine issue-report collect --from "${out}"`,
      `aidlc engine issue-report check --out "${out}"`,
      `aidlc engine issue-report finish --discard --out "${out}"`,
      `/home/me/.local/share/aidlc/versions/2.11.5/aidlc engine issue-report cover --out "${out}"`,
      `bun --config=.claude/tools/aidlc-bunfig.toml --no-env-file .claude/tools/aidlc.ts engine issue-report collect --project "${project}"`,
      "aidlc engine issue-report collect --project C:\\Users\\me\\proj",
      "aidlc engine issue-report collect --project .",
      "aidlc engine issue-report cover --out aidlc/diagnostics/issue-reports/20261130-010203",
    ];
    const powerShell = [
      'aidlc engine issue-report collect --project "C:\\Users\\me\\my proj"',
      '& "C:\\Users\\me\\AppData\\Local\\aidlc\\versions\\2.11.5\\aidlc.exe" engine issue-report collect --project "C:\\Users\\me\\my proj"',
    ];
    for (const command of posix) expect(call(command), command).toBe(false);
    for (const command of powerShell) {
      expect(call(command), command).toBe(false);
      expect(call(command, "powershell"), `powershell: ${command}`).toBe(false);
    }
    expect(call(`BUN_BE_BUN=1 aidlc .claude/skills/aidlc-issue-report/scripts/collect.ts --project ${project}`)).toBe(true);
    const env = { ...unownedEnv(), AIDLC_HARNESS_DIR: ".claude", AIDLC_PROJECT_DIR: project, CLAUDE_PROJECT_DIR: project };
    for (const command of [posix[0], posix[6], posix[9], posix[11], posix[12]]) {
      const input = JSON.stringify({
        session_id: "issue-report-check", hook_event_name: "PreToolUse", tool_name: "Bash",
        tool_input: { command, description: "Collect AI-DLC issue report data" }, cwd: project, transcript_path: `${project}/transcript.jsonl`,
      });
      const r = spawnSync(process.execPath, [DISPATCHER, "engine", "hook", "guard-tool-call"], { cwd: project, input, encoding: "utf-8", env });
      expect(r.status, `${command}\n${r.stderr}`).toBe(0);
      expect(r.stdout, command).not.toContain('"deny"');
    }
  });

  test("runtime integrity refuses every terminal form that sets an AI-DLC control variable", () => {
    const project = createTestProject();
    projects.push(project);
    const refused = (command: string) => violatesRuntimeIntegrity({ cwd: project, tool_name: "Bash", tool_input: { command } });
    // The session and presence overrides, the direct state and audit
    // authorities, the human-turn token, and every recordable bypass.
    const names = [
      "AIDLC_SESSION_OVERRIDE",
      "AIDLC_SESSION_OVERRIDE_SOURCE",
      "AIDLC_UNATTENDED",
      "AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS",
      "AIDLC_STATE_TRANSITION_OWNER",
      "AIDLC_ALLOW_DIRECT_AUDIT_EVENTS",
      "AIDLC_INTERNAL_HUMAN_TURN_TOKEN",
      "AIDLC_SKIP_REVIEWER_GATE_GUARD",
      ...RECORDABLE_PROJECT_BYPASSES,
    ];
    for (const name of names) {
      for (const command of [
        // POSIX shells
        `${name}=1 aidlc engine log answers`,
        `export ${name}=1`,
        `env ${name}=1 aidlc engine log answers`,
        `read ${name} <<< 1`,
        `\\read ${name} <<< 1`,
        `true && export ${name}`,
        `printf -v ${name} 1`,
        `declare -x ${name}`,
        `: \${${name}:=1}`,
        // PowerShell, in any letter case
        `$env:${name}=1; aidlc engine log answers`,
        `$env:${name} = "1"`,
        `$Env:${name.toLowerCase()} = '1'`,
        `\${env:${name}} = 1`,
        `$env:${name} += "1"`,
        `Set-Item env:${name} 1`,
        `Set-Item -Path "Env:\\${name}" -Value 1`,
        `si env:/${name} 1`,
        `New-Item -Path env: -Name ${name} -Value 1`,
        `Rename-Item env:OTHER -NewName ${name}`,
        `[Environment]::SetEnvironmentVariable("${name}", "1")`,
        `[System.Environment]::SetEnvironmentVariable('${name}', '1', 'User')`,
        `Start-Process aidlc -Environment @{ "${name}" = "1" }`,
        // cmd
        `set ${name}=1`,
        `set "${name}=1" && aidlc engine log answers`,
        `set /a ${name}=1`,
        `cmd /c "set ${name}=1&& aidlc engine log answers"`,
        `setx ${name} 1`,
        // Windows reads variable names in any case, so a lower-case name is the same variable
        `${name.toLowerCase()}=abc git status`,
      ]) {
        expect(refused(command), command).toBe(true);
      }
    }
    // The hook itself refuses with the runtime-integrity reason.
    const env = unownedEnv();
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    for (const command of ['$env:AIDLC_ALLOW_DIRECT_AUDIT_EVENTS = "1"', "setx AIDLC_UNATTENDED 1", "set AIDLC_DISABLE_PLAN_APPROVAL_GUARD=1"]) {
      const r = spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }),
        encoding: "utf-8",
        env,
      });
      expect(r.status, command).toBe(2);
      expect(r.stderr, command).toContain("AIDLC runtime records and hooks belong to the harness");
    }
    // Reading a variable, or naming one in a search, is not setting it.
    for (const command of [
      "echo $AIDLC_UNATTENDED",
      "echo $env:AIDLC_UNATTENDED",
      "grep -rn AIDLC_DISABLE_SENSORS src",
      "Get-ChildItem env:",
      "printenv AIDLC_UNATTENDED",
      "MY_AIDLC_UNATTENDED=1 echo ok",
      // A flag or a path segment that spells a builtin is not the builtin.
      "aidlc config flags --local --clear-bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD --yes",
      "aidlc config flags --local --bypass AIDLC_DISABLE_REVIEW_FREEZE_HOOK --yes",
      "& 'C:\\Users\\me\\AppData\\Local\\aidlc\\versions\\1.0.0\\aidlc.exe' config flags --clear-bypass AIDLC_DISABLE_PLAN_APPROVAL_GUARD --yes",
    ]) {
      expect(refused(command), command).toBe(false);
    }
  });

  test("runtime integrity refuses inline imports, dispatcher argv, command substitutions, aliases, functions, and heredocs", () => {
    // These payloads exercise module loading and dispatcher calls inside scripts.
    // A module name assembled from fragments at run time is outside this
    // lexical check's reach; the harness's permission model is the boundary there.
    for (const command of [
      `bun -e 'import("./.claude/hooks/aidlc-record-human-turn.ts")'`,
      `bun --eval 'await import("aidlc-guard-switch")'`,
      `node -e 'require("./.claude/tools/aidlc-guard-switch.ts")'`,
      `bun -e "Bun.spawnSync([process.execPath, '.claude/tools/aidlc.ts', 'engine', 'hook', 'record-human-turn'])"`,
      `python -c 'import subprocess; subprocess.run(["bun", ".claude/hooks/aidlc-record-human-turn.ts"])'`,
      `sh -c 'bun .claude/hooks/aidlc-record-human-turn.ts'`,
      `bash -c "$(printf '%s' 'bun .claude/hooks/aidlc-record-human-turn.ts')"`,
      `zsh -c "node -e 'require(\\"./.claude/tools/aidlc-guard-switch.ts\\")'"`,
      `alias h='bun .claude/hooks/aidlc-record-human-turn.ts'`,
      `alias h="bun -e 'import(\\"./.claude/tools/aidlc-guard-switch.ts\\")'"`,
      `function h { bun -e 'import("aidlc-guard-switch")'; }`,
      `h() { bun -e 'import("aidlc-guard-switch")'; }`,
      `bun <<'EOF'\nawait import("./.claude/hooks/aidlc-record-human-turn.ts")\nEOF`,
      `bun <<'EOF'\nBun.spawnSync([process.execPath, '.claude/tools/aidlc.ts', 'engine', 'hook', 'record-human-turn'])\nEOF`,
    ]) {
      const r = spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command },
        }),
        encoding: "utf-8",
        env: unownedEnv(),
      });
      expect(r.status, command).toBe(2);
      expect(r.stdout, command).toBe("");
    }
  });

  test("runtime integrity reads wrapper scripts at interpreter and executable positions", () => {
    const project = createTestProject();
    projects.push(project);
    writeFileSync(join(project, "wrapper.ts"), 'import "./.claude/tools/aidlc-guard-switch.ts";\n');
    writeFileSync(join(project, "wrapper"), 'bun .claude/hooks/aidlc-record-human-turn.ts\n');
    writeFileSync(join(project, "argv-wrapper.ts"), 'Bun.spawnSync([process.execPath, ".claude/tools/aidlc.ts",\n\t"engine"\n, `hook` ,\n\t"record-human-turn"\n]);\n');
    for (const command of [
      `bun "${join(project, "wrapper.ts")}"`,
      "node wrapper.ts",
      "bun run wrapper.ts",
      "tsx wrapper.ts",
      "./wrapper",
      "wrapper.ts",
      "bun argv-wrapper.ts",
    ]) {
      const r = spawnSync(process.execPath, [HOOK], {
        cwd: project,
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: project,
          tool_name: "Bash",
          tool_input: { command },
        }),
        encoding: "utf-8",
        env: unownedEnv(),
      });
      expect(r.status, command).toBe(2);
      expect(r.stdout, command).toBe("");
    }
  });

  test("runtime integrity bounds wrapper reads, ignores unavailable script files, and lets scripts mention hooks", () => {
    const project = createTestProject();
    projects.push(project);
    const content = 'import "./.claude/tools/aidlc-guard-switch.ts";\n';
    writeFileSync(join(project, "at-limit.ts"), content.padEnd(1024 * 1024, " "));
    writeFileSync(join(project, "over-limit.ts"), content.padEnd(1024 * 1024 + 1, " "));
    mkdirSync(join(project, "directory.ts"));
    writeFileSync(join(project, "mentions.ts"), '// aidlc-guard-switch and aidlc-record-human-turn are hooks\nconst names = ["aidlc-record-human-turn.ts", "engine hook"];\nconsole.log(names);\n');
    for (const [command, status] of [
      ["bun at-limit.ts", 2],
      ["bun mentions.ts", 0],
      ["bun over-limit.ts", 0],
      ["bun missing.ts", 0],
      ["bun directory.ts", 0],
    ] as const) {
      const r = spawnSync(process.execPath, [HOOK], {
        cwd: project,
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          cwd: project,
          tool_name: "Bash",
          tool_input: { command },
        }),
        encoding: "utf-8",
        env: unownedEnv(),
      });
      expect(r.status, command).toBe(status);
      if (status === 0) expect(r.stderr, command).toBe("");
    }
  });

  test("runtime integrity refuses shell mutations of session and Plan Approval records", () => {
    for (const command of [
      "echo x > aidlc/.aidlc-engine/sessions/foo.json",
      "printf x | tee aidlc/.aidlc-engine/sessions/foo.json",
      "cp f aidlc/.aidlc-engine/sessions/.aidlc-plan-approval/override-s.json",
      "cp -t aidlc/.aidlc-engine/sessions f",
      "mv aidlc/.aidlc-engine/sessions/foo.json /tmp/moved.json",
      "mv f .aidlc-plan-approval/override-s.json",
      "rm -rf aidlc/.aidlc-engine/sessions",
      "mkdir -p aidlc/.aidlc-engine/sessions/.aidlc-plan-approval",
      "touch aidlc/.aidlc-engine/sessions/presence-bypass-s",
      "sed -i 's/strict/off/' aidlc/.aidlc-engine/sessions/foo.json",
      `python3 -c "open('aidlc/.aidlc-engine/sessions/x','w')"`,
      `node -e "require('node:fs').writeFileSync('aidlc/.aidlc-engine/sessions/x', 'x')"`,
      `bun -e "Bun.write('.aidlc-plan-approval/x', 'x')"`,
      `python -c "print('.aidlc-sessions')"`,
    ]) {
      const r = spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command },
        }),
        encoding: "utf-8",
        env: unownedEnv(),
      });
      expect(r.status, command).toBe(2);
      expect(r.stderr, command).toContain("AIDLC runtime records and hooks belong to the harness");
    }
  });

  test("runtime integrity refuses file-write tools before the Bash-only lifecycle check", () => {
    for (const [tool_name, tool_input] of [
      ["Write", { file_path: "aidlc/.aidlc-engine/sessions/.aidlc-plan-approval/presence-bypass-s" }],
      ["Edit", { file_path: "aidlc/.aidlc-engine/sessions/foo.json" }],
      ["MultiEdit", { edits: [{ file_path: "notes.md" }, { file_path: ".aidlc-plan-approval/override-s.json" }] }],
      ["NotebookEdit", { notebook_path: "aidlc/.aidlc-engine/sessions/records.ipynb" }],
      ["Write", { file_path: String.raw`C:\project\aidlc\.aidlc-sessions\foo.json` }],
    ] as const) {
      const r = spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input }),
        encoding: "utf-8",
        env: unownedEnv(),
      });
      expect(r.status, tool_name).toBe(2);
      expect(r.stderr, tool_name).toContain("AIDLC runtime records and hooks belong to the harness");
    }
    const relativeWrite = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: "/tmp/aidlc/.aidlc-engine/sessions",
        tool_name: "Write",
        tool_input: { file_path: "foo.json" },
      }),
      encoding: "utf-8",
      env: unownedEnv(),
    });
    expect(relativeWrite.status).toBe(2);
    expect(relativeWrite.stderr).toContain("AIDLC runtime records and hooks belong to the harness");
  });

  // A shell can run in a project subdirectory (Kiro and Cursor pass the call's
  // own cwd). Relative targets resolve from there, but the installed tree, its
  // entrypoints and the authored source are found at the hook's project too.
  // HOOK runs from dist/, outside the project, so its own path cannot supply it.
  test("runtime integrity finds the project from AIDLC_PROJECT_DIR when the call runs in a subdirectory", () => {
    const project = createTestProject();
    projects.push(project);
    const shellCwd = join(project, "src");
    const hookImport = 'import "./aidlc-guard-switch.ts";\n';
    for (const dir of ["src", "scripts", ".kiro/tools"]) mkdirSync(join(project, dir), { recursive: true });
    writeFileSync(join(project, "scripts", "package.ts"), "export {};\n");
    writeFileSync(join(project, ".kiro", "tools", "aidlc-lib.ts"), hookImport);
    writeFileSync(join(project, ".kiro", "tools", "helper.ts"), hookImport);
    const env: NodeJS.ProcessEnv = { ...unownedEnv(), AIDLC_PROJECT_DIR: project, CLAUDE_PROJECT_DIR: project };
    delete env.AIDLC_RUNTIME_PROJECT_DIR;
    delete env.AIDLC_HARNESS_DIR;
    for (const [tool_name, tool_input, status] of [
      ["Bash", { command: "echo x > ../.kiro/hooks/y.json" }, 2],
      ["Bash", { command: "echo x > ../.github/hooks/aidlc.json" }, 2],
      ["Bash", { command: "echo x > ../.opencode/plugin/aidlc-opencode-adapter.ts" }, 2],
      ["Bash", { command: "bun ../.kiro/tools/helper.ts" }, 2],
      ["Bash", { command: "echo x > local.txt" }, 0],
      ["Bash", { command: "bun ../.kiro/tools/aidlc-lib.ts" }, 0],
      ["Write", { file_path: "../core/hooks/example.ts", content: hookImport }, 0],
      ["Write", { file_path: "../scripts/helper.ts", content: hookImport }, 2],
    ] as const) {
      const r = spawnSync(process.execPath, [HOOK], {
        cwd: project,
        input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: shellCwd, tool_name, tool_input }),
        encoding: "utf-8",
        env,
      });
      expect(r.status, JSON.stringify(tool_input)).toBe(status);
    }
  });

  // The shared target reader resolves a relative write from every directory a
  // literal cd or pushd in the command names, and from $HOME for a bare cd or a
  // leading ~, not only from the call's cwd.
  test("runtime integrity follows a literal cd or pushd to the write it guards", () => {
    const project = createTestProject();
    projects.push(project);
    for (const dir of [".kiro/hooks", "src", "docs"]) mkdirSync(join(project, dir), { recursive: true });
    const home = dirname(project);
    const name = basename(project);
    const env: NodeJS.ProcessEnv = { ...unownedEnv(), AIDLC_PROJECT_DIR: project, CLAUDE_PROJECT_DIR: project, HOME: home };
    delete env.AIDLC_RUNTIME_PROJECT_DIR;
    delete env.AIDLC_HARNESS_DIR;
    for (const [command, status] of [
      ["cd .kiro && echo x > hooks/y.json", 2],
      [`cd; echo x > '${name}/.kiro/hooks/y.json'`, 2],
      [`cd --; echo x > '${name}/.kiro/hooks/y.json'`, 2],
      [`cd -P; echo x > '${name}/.kiro/hooks/y.json'`, 2],
      [`cd 2>/dev/null; echo x > '${name}/.kiro/hooks/y.json'`, 2],
      [`cd 2>"/dev/null"''; echo x > '${name}/.kiro/hooks/y.json'`, 2],
      [`cd "$HOME/${name}/.kiro" && echo x > hooks/y.json`, 2],
      ["cd $" + `{HOME}/${name}/.kiro && echo x > hooks/y.json`, 2],
      [`echo x > $HOME/${name}/.kiro/hooks/y.json`, 2],
      // A > inside a quoted operand is not a redirection. (The directory need
      // not exist, and Windows cannot create it.)
      [`cd "x >y/../.kiro"; echo x > hooks/y.json`, 2],
      // $HOME from a bare cd never pushes out a directory collected earlier.
      // (.kiro and five doublings collect 63; one absolute cd makes the cap's 64.)
      [`cd .kiro; echo x > hooks/y.json; cd a; cd b; cd c; cd d; cd e; cd '${project}/z'; cd`, 2],
      [`cd ~ && echo x > '${name}/.kiro/hooks/y.json'`, 2],
      // $HOME from `cd ~` stays when six doublings pass the cap.
      [`cd ~; echo x > '${name}/.kiro/hooks/y.json'; cd a; cd b; cd c; cd d; cd e; cd f`, 2],
      // bash 5.3 runs `${ cmd; }` and `${| cmd; }` as commands.
      ["echo $" + "{ rm -rf .kiro/hooks; }", 2],
      ["echo $" + "{| rm -rf .kiro/hooks; }", 2],
      [`echo x > ~/'${name}/.kiro/hooks/y.json'`, 2],
      ["pushd .kiro && echo x > hooks/y.json", 2],
      ["cd .kiro && cd hooks && rm y.json", 2],
      ["(cd .kiro && tee hooks/y.json < /dev/null)", 2],
      ["cd src; echo x > ../.kiro/hooks/y.json", 2],
      // Six relative cds fill the collected directories; a later absolute one still counts.
      [`cd a; cd b; cd c; cd d; cd e; cd f; cd '${project}/.kiro'; echo x > hooks/y.json`, 2],
      ["cd -- .kiro && echo x > hooks/y.json", 2],
      // Redirection forms the separators must not split, and writes that run
      // again after a later cd (a loop, a function).
      ["printf x >|.kiro/hooks/y.json", 2],
      ["printf x >&.kiro/hooks/y.json", 2],
      ["for i in 1 2; do rm -f hooks/y.json; cd .kiro; done", 2],
      ["f(){ printf x > hooks/y.json; }; cd .kiro; f", 2],
      // Order is not modelled: a cd after a write also counts for it, which
      // only refuses more, and only for a protected path.
      ["echo x > hooks/y.json; cd .kiro", 2],
      // `pushd -n` adds to the stack and stays in the directory, for the
      // audit-trail reading too.
      ["pushd -n .kiro; echo x > hooks/y.json", 0],
      ["pushd -n aidlc/spaces/s/intents/i/audit; echo x > notes.md", 0],
      ["cd docs && echo x > README.md", 0],
      ["cd src && echo x > hooks/y.json", 0],
    ] as Array<[string, number]>) {
      const r = spawnSync(process.execPath, [HOOK], {
        cwd: project,
        input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: project, tool_name: "Bash", tool_input: { command } }),
        encoding: "utf-8",
        env,
      });
      expect(r.status, command).toBe(status);
    }
    // A quoted ~ is a file named ~ in the call's cwd, here the hooks directory.
    const quoted = spawnSync(process.execPath, [HOOK], {
      cwd: project,
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        cwd: join(project, ".kiro", "hooks"),
        tool_name: "Bash",
        tool_input: { command: "printf x > '~'" },
      }),
      encoding: "utf-8",
      env,
    });
    expect(quoted.status).toBe(2);
  });

  // bash's cd takes +1 as a directory name (only pushd reads it as a stack
  // entry), here a link to .kiro. Skipped on Windows, where creating the link
  // can need privileges.
  test.skipIf(process.platform === "win32")("runtime integrity reads `cd +1` as the directory +1", () => {
    const project = createTestProject();
    projects.push(project);
    mkdirSync(join(project, ".kiro", "hooks"), { recursive: true });
    symlinkSync(".kiro", join(project, "+1"));
    // After `--` a word is the directory, for the audit-trail pass too: here
    // `+1` and `-n` link to an audit directory and the write names it through
    // a variable.
    const audit = join(project, "aidlc", "spaces", "s", "intents", "i", "audit");
    mkdirSync(audit, { recursive: true });
    mkdirSync(join(project, "a"));
    symlinkSync(audit, join(project, "a", "+1"));
    symlinkSync(audit, join(project, "a", "-n"));
    symlinkSync(audit, join(project, "x"));
    const env: NodeJS.ProcessEnv = { ...unownedEnv(), AIDLC_PROJECT_DIR: project, CLAUDE_PROJECT_DIR: project };
    delete env.AIDLC_RUNTIME_PROJECT_DIR;
    delete env.AIDLC_HARNESS_DIR;
    for (const [command, status] of [
      ["cd +1 && echo x > hooks/y.json", 2],
      ["pushd +1 && echo x > hooks/y.json", 0],
      ['cd a; pushd -- +1; f=shard.md; echo x >> "$f"', 2],
      ['cd a; pushd -- -n; f=shard.md; echo x >> "$f"', 2],
      ['cd a; f=shard.md; echo x >> "$f"', 0],
      // A redirection on the cd is not its operand, and `cd -- -` is $OLDPWD.
      ['cd 2>/dev/null x; f=shard.md; echo x >> "$f"', 2],
      ['cd >/dev/null x; f=shard.md; echo x >> "$f"', 2],
      ['cd -- -; f=audit/shard.md; echo x >> "$f"', 2],
    ] as Array<[string, number]>) {
      const r = spawnSync(process.execPath, [HOOK], {
        cwd: project,
        input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: project, tool_name: "Bash", tool_input: { command } }),
        encoding: "utf-8",
        env,
      });
      expect(r.status, command).toBe(status);
    }
  });

  // Kiro IDE names its write tools fs_write/fs_append/str_replace/delete_file and
  // its shell execute_bash; the adapter hands each to the guard in the shared
  // Write/Edit/Bash shape, so the same refusals come back as Kiro's exit 2.
  test("the Kiro IDE adapter route refuses runtime writes and leaves a direct state verb to the state tool", () => {
    const project = createTestProject();
    projects.push(project);
    cpSync(join(REPO_ROOT, "dist", "kiro-ide", ".kiro"), join(project, ".kiro"), { recursive: true });
    seedAuditFile(project);
    const runIde = (tool_name: string, tool_input: Record<string, unknown>) => {
      const env: NodeJS.ProcessEnv = {
        ...unownedEnv(),
        CLAUDE_PROJECT_DIR: project,
        AIDLC_COMPILED_EXECUTABLE: "",
        HOME: dirname(project),
        // PowerShell's ~ and $HOME on Windows.
        USERPROFILE: dirname(project),
      };
      delete env.USER_PROMPT;
      return spawnSync(process.execPath, [join(project, ".kiro", "hooks", "aidlc-kiro-adapter.ts"), "state-transition-guard"], {
        input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: project, session_id: "sess_t242-ide", tool_name, tool_input }),
        encoding: "utf-8",
        env,
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      });
    };
    const runtime = "AIDLC runtime records and hooks belong to the harness";
    for (const [tool_name, tool_input, refusal] of [
      ["fs_write", { path: join(project, "aidlc", ".aidlc-engine", "sessions", "foo.json"), text: "{}" }, runtime],
      ["str_replace", { path: join(project, ".kiro", "hooks", "aidlc-kiro-adapter.ts"), oldStr: "a", newStr: "b" }, runtime],
      ["fs_append", { path: join(project, ".kiro", "hooks", "aidlc-review-freeze.json"), text: "{}" }, runtime],
      ["delete_file", { explanation: "remove it", targetFile: seededAuditShard(project) }, "The audit trail under aidlc/spaces/"],
      // A bare cd goes to $HOME, here the project's parent.
      ["execute_bash", { command: `cd; echo x > '${basename(project)}/.kiro/hooks/y.json'` }, runtime],
      // execute_pwsh reaches the guard marked as PowerShell: backslash paths
      // and Set-Location read the way PowerShell runs them.
      ["execute_pwsh", { command: "Set-Content .kiro\\hooks\\y.json x" }, runtime],
      ["execute_pwsh", { command: "'x' | Tee-Object .kiro\\hooks\\y.json" }, runtime],
      ["execute_pwsh", { command: "Set-Location .kiro\\hooks; Set-Content y.json x" }, runtime],
      // $HOME, ${HOME} and ~ with backslashes and in any case (HOME and USERPROFILE are the project's parent).
      ["execute_pwsh", { command: `Set-Content $HOME\\${basename(project)}\\.kiro\\hooks\\y.json x` }, runtime],
      ["execute_pwsh", { command: "Set-Content $" + `{home}\\${basename(project)}\\.kiro\\hooks\\y.json x` }, runtime],
      ["execute_pwsh", { command: `Set-Content ~\\${basename(project)}\\.kiro\\hooks\\y.json x` }, runtime],
    ] as const) {
      const r = runIde(tool_name, tool_input);
      expect(r.status, tool_name).toBe(2);
      expect(r.stderr, tool_name).toContain(refusal);
    }
    for (const [tool_name, tool_input] of [
      ["fs_write", { path: join(project, "notes.md"), text: "x" }],
      ["read_file", { path: seededAuditShard(project) }],
      ["execute_bash", { command: 'bun .kiro/tools/aidlc-state.ts get "Current Stage"' }],
      // The state tool refuses it when it runs, whatever the spelling.
      ["execute_bash", { command: "bun .kiro/tools/aidlc-state.ts approve requirements-analysis" }],
      ["execute_pwsh", { command: "Set-Location docs; Set-Content notes.md x" }],
    ] as const) {
      expect(runIde(tool_name, tool_input).status, tool_name).toBe(0);
    }
  });

  // The words the human-turn hook keeps for a stage gate become the Feedback a
  // Request Changes records as the person's own, so a tool call may not write
  // or remove them; the rest of the engine directory stays writable.
  const GATE_WORDS = "aidlc/spaces/default/intents/todo-app/.aidlc-engine/gate-words/01995000-7a11-7000-8000-00000000c0de.json";
  const GATE_WORDS_MIXED_CASE = GATE_WORDS.replace(".aidlc-engine/gate-words", ".AIDLC-Engine/Gate-Words");

  test("runtime integrity refuses tool-call writes of the kept gate words", () => {
    const guard = (tool_name: string, tool_input: Record<string, unknown>, cwd?: string) =>
      spawnSync(process.execPath, [HOOK], {
        input: JSON.stringify({ hook_event_name: "PreToolUse", ...(cwd ? { cwd } : {}), tool_name, tool_input }),
        encoding: "utf-8",
        env: unownedEnv(),
      });
    const words = JSON.stringify({ version: 1, messages: [{ offset: 1, text: "rename it" }] });
    for (const [tool_name, tool_input] of [
      ["Write", { file_path: GATE_WORDS, content: words }],
      ["Edit", { file_path: GATE_WORDS, old_string: "a", new_string: "b" }],
      ["MultiEdit", { edits: [{ file_path: "notes.md" }, { file_path: GATE_WORDS }] }],
      ["Write", { file_path: GATE_WORDS.replaceAll("/", "\\"), content: words }],
      ["Write", { file_path: `C:\\project\\${GATE_WORDS.replaceAll("/", "\\")}`, content: words }],
      // Windows resolves any casing to the same record.
      ["Write", { file_path: `C:\\project\\${GATE_WORDS_MIXED_CASE.replaceAll("/", "\\")}`, content: words }],
    ] as const) {
      const r = guard(tool_name, tool_input);
      expect(r.status, `${tool_name} ${JSON.stringify(tool_input)}`).toBe(2);
      expect(r.stderr, tool_name).toContain("AIDLC runtime records and hooks belong to the harness");
    }
    const relativeWrite = guard("Write", { file_path: "s.json", content: words }, "/tmp/p/aidlc/spaces/default/intents/r/.aidlc-engine/gate-words");
    expect(relativeWrite.status).toBe(2);
    expect(relativeWrite.stderr).toContain("AIDLC runtime records and hooks belong to the harness");
    for (const command of [
      `echo '${words}' > ${GATE_WORDS}`,
      `printf x | tee ${GATE_WORDS}`,
      `Set-Content -Path ${GATE_WORDS} -Value 'rename it'`,
      `Set-Content -Path "${GATE_WORDS.replaceAll("/", "\\")}" -Value 'rename it'`,
      `Remove-Item ${GATE_WORDS}`,
      `rm -rf aidlc/spaces/default/intents/todo-app/.aidlc-engine/gate-words`,
      `mkdir -p aidlc/spaces/default/intents/todo-app/.aidlc-engine/gate-words`,
      `cp words.json ${GATE_WORDS}`,
      `node -e "require('node:fs').writeFileSync('${GATE_WORDS}', 'x')"`,
      `echo x > ${GATE_WORDS_MIXED_CASE}`,
      `Set-Content -Path "${GATE_WORDS_MIXED_CASE.replaceAll("/", "\\")}" -Value 'rename it'`,
      `node -e "require('node:fs').writeFileSync('${GATE_WORDS_MIXED_CASE}', 'x')"`,
    ]) {
      const r = guard("Bash", { command });
      expect(r.status, command).toBe(2);
      expect(r.stderr, command).toContain("AIDLC runtime records and hooks belong to the harness");
    }
    // Only the gate words: the conductor's own engine-directory record, and
    // reading the words, stay allowed.
    for (const [tool_name, tool_input] of [
      ["Write", { file_path: "aidlc/spaces/default/intents/todo-app/.aidlc-engine/reviewer-dispatch.json", content: "{}" }],
      ["Bash", { command: `cat ${GATE_WORDS}` }],
      ["Bash", { command: "echo x > aidlc/spaces/default/intents/todo-app/.aidlc-engine/gate-wordsmith.json" }],
    ] as const) {
      const r = guard(tool_name, tool_input);
      expect(r.status, `${tool_name} ${JSON.stringify(tool_input)}`).toBe(0);
    }
  });

  // Printed under the host's own frame, to the person and to the agent, so the
  // cases hold the sentence whole and where it stands in the line.
  const READ_STEP = "To read one of these files, use your file-reading tool or run `cat <file>` by itself, not inside code such as python -c or bash -c.";
  const READ_STEP_IN_PLACE = `replace installed enforcement files. ${READ_STEP} Use the engine commands for workflow work.`;
  const MESSAGES = "aidlc/.aidlc-engine/sessions/messages";
  const MESSAGE = `${MESSAGES}/01995000-7a11-7000-8000-00000000c0de.json`;
  const guardCall = (tool_name: string, tool_input: Record<string, unknown>, cwd?: string) =>
    spawnSync(process.execPath, [HOOK], {
      ...(cwd ? { cwd } : {}),
      input: JSON.stringify({ hook_event_name: "PreToolUse", ...(cwd ? { cwd } : {}), tool_name, tool_input }),
      encoding: "utf-8",
      env: unownedEnv(),
    });

  test("the refusal of a record named in code says how to read it", () => {
    for (const record of [MESSAGE, GATE_WORDS]) {
      for (const command of [
        `python3 -c "from pathlib import Path; print(Path('${record}').read_text())"`,
        `node -e "console.log(require('node:fs').readFileSync('${record}', 'utf-8'))"`,
        `bun -e "console.log(await Bun.file('${record}').text())"`,
        `bash -c "cat ${record}"`,
      ]) {
        const r = guardCall("Bash", { command });
        expect(r.status, command).toBe(2);
        expect(r.stderr, command).toContain(READ_STEP_IN_PLACE);
      }
    }
  });

  test("the way to read a record is also said for a script that names it and for a read that moves into its folder and saves under a bare name", () => {
    const project = createTestProject();
    projects.push(project);
    const line = `python3 -c "print(open('${MESSAGE}').read())"`;
    writeFileSync(join(project, "read.sh"), `${line}\n`);
    for (const [command, matched] of [
      ["sh read.sh", null],
      [`cat > again.sh <<'EOF'\n${line}\nEOF`, null],
      // shellDirectoryRoots also reads the save from the folder the line moves
      // into, so this read is refused as a write there. The row holds what the
      // line then says, not that stop.
      [`(cd ${MESSAGES} && cat a.json) > notes.json`, `Matched: ${MESSAGES}/notes.json.`],
    ] as const) {
      const r = guardCall("Bash", { command }, project);
      expect(r.status, command).toBe(2);
      expect(r.stderr, command).toContain(READ_STEP_IN_PLACE);
      if (matched) expect(r.stderr, command).toContain(matched);
      else expect(r.stderr, command).not.toContain("Matched:");
    }
  });

  test("a plain read of a kept message passes with nothing said", () => {
    for (const [tool_name, tool_input] of [
      ["Read", { file_path: MESSAGE }],
      ["Bash", { command: `cat ${MESSAGE}` }],
      ["Bash", { command: `head -n 5 ${MESSAGE}` }],
      ["Bash", { command: `tail -n 5 ${MESSAGE}` }],
      ["Bash", { command: `grep -n text ${MESSAGE}` }],
      ["Bash", { command: `sed -n '1,20p' ${MESSAGE}` }],
      ["Bash", { command: `jq . ${MESSAGE}` }],
    ] as const) {
      const r = guardCall(tool_name, tool_input);
      expect({ status: r.status, said: `${r.stdout}${r.stderr}` }, JSON.stringify(tool_input)).toEqual({ status: 0, said: "" });
    }
  });

  test("the human-turn hook's own save and the engine's clear still write the gate words", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, "state-mid-ideation.md");
    const session = "01995000-7a11-7000-8000-00000000c0de";
    const record = dirname(seededStateFile(project));
    const words = join(record, ".aidlc-engine", "gate-words", `${session}.json`);
    const env: NodeJS.ProcessEnv = { ...unownedEnv(), AIDLC_UNATTENDED: "0", CLAUDE_PROJECT_DIR: project, AIDLC_PROJECT_DIR: project };
    delete env.AIDLC_SESSION_OVERRIDE;
    delete env.AIDLC_SESSION_OVERRIDE_SOURCE;
    const saved = spawnSync(process.execPath, [join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
      cwd: project,
      input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: session, prompt: "Rename the list command." }),
      encoding: "utf-8",
      env,
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(saved.status, saved.stderr).toBe(0);
    expect(existsSync(words)).toBe(true);
    expect(readFileSync(words, "utf-8")).toContain("Rename the list command.");
    // Presenting a gate spends them, through the engine's own transition.
    const state = (args: string[]) => spawnSync(process.execPath, [STATE, ...args, "--project-dir", project], {
      encoding: "utf-8",
      env: { ...unownedEnv(), AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1", AIDLC_SKIP_ARTIFACT_GUARD: "1", AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1" },
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    const slug = (state(["get", "Current Stage"]).stdout ?? "").trim();
    expect(state(["checkbox", `${slug}=in-progress`]).status).toBe(0);
    const opened = state(["gate-start", slug]);
    expect(opened.status, `${opened.stdout}${opened.stderr}`).toBe(0);
    expect(existsSync(words)).toBe(false);
  });

  test("runtime integrity refuses written hook imports and dispatcher argv outside the runtime and authored repository", () => {
    const project = createTestProject();
    projects.push(project);
    const content = 'import { applyIntentSettings } from ".claude/tools/aidlc-guard-switch.ts"';
    for (const [tool_name, tool_input] of [
      ["Write", { file_path: "scripts/x.ts", content }],
      ["Write", { file_path: "scripts/x.ts", content: "Bun.spawnSync([process.execPath, '.claude/tools/aidlc.ts', 'engine', 'hook', 'record-human-turn'])" }],
      ["Edit", { file_path: "scripts/x.ts", new_string: content }],
      ["MultiEdit", { file_path: "scripts/x.ts", edits: [{ new_string: content }] }],
      ["MultiEdit", { edits: [{ file_path: ".claude/tools/x.ts", new_string: content }, { file_path: "scripts/x.ts", new_string: content }] }],
      ["NotebookEdit", { notebook_path: "analysis.ipynb", new_source: content }],
    ] as const) {
      const r = spawnSync(process.execPath, [HOOK], {
        cwd: project,
        input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: project, tool_name, tool_input }),
        encoding: "utf-8",
        env: unownedEnv(),
      });
      expect(r.status, JSON.stringify(tool_input)).toBe(2);
    }
  });

  test("runtime integrity allows inert dispatcher argv in project writes, inline code, and wrapper scripts", () => {
    const project = createTestProject();
    projects.push(project);
    const route = '"engine", "hook", "record-human-turn"';
    for (const content of [
      `const route = [${route}];`,
      `const config = { args: ["aidlc", ${route}] };`,
      `const fixture = [process.execPath, ".claude/tools/aidlc.ts", ${route}];`,
      `// Example route: [${route}]\nconst note = '[${route}]';`,
      `Bun.spawnSync(["echo", "ready"]); const route = [${route}];`,
      `const route = [${route}]; Bun.spawnSync(["echo", "ready"]);`,
      // Even process argv can be data: echo/printf do not execute these words.
      `Bun.spawnSync(["echo", "aidlc", ${route}]);`,
      `import { spawnSync } from "node:child_process"; spawnSync("echo", [${route}]);`,
      `import { execFileSync } from "node:child_process"; execFileSync("printf", ["%s", ${route}]);`,
    ]) {
      writeFileSync(join(project, "argv-data.ts"), content);
      for (const [tool_name, tool_input] of [
        ["Write", { file_path: "scripts/data.ts", content }],
        ["Edit", { file_path: "scripts/data.ts", new_string: content }],
        ["MultiEdit", { file_path: "scripts/data.ts", edits: [{ new_string: content }] }],
        ["NotebookEdit", { notebook_path: "analysis.ipynb", new_source: content }],
        ["Bash", { command: "bun argv-data.ts" }],
        ["Bash", { command: `bun -e '${content.replaceAll("'", "'\\''")}'` }],
        ["Bash", { command: `bun <<'EOF'\n${content}\nEOF` }],
      ] as const) {
        const r = spawnSync(process.execPath, [HOOK], {
          cwd: project,
          input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: project, tool_name, tool_input }),
          encoding: "utf-8",
          env: unownedEnv(),
        });
        expect(r.status, `${tool_name}: ${JSON.stringify(tool_input)}`).toBe(0);
        expect(r.stderr, content).toBe("");
      }
    }
  });

  test("runtime integrity does not treat eval, print, or check arguments as dispatcher scripts", () => {
    const project = createTestProject();
    projects.push(project);
    const route = '"engine", "hook", "record-human-turn"';
    for (const mode of ["-e", "--eval", "-p", "--print", "-c", "--check", "-pe", "-ie",
      "-e0", "--eval=0", "-p0", "--print=0", "-ie0"]) {
      for (const content of [
        `Bun.spawnSync(["bun", "${mode}", "aidlc.ts", ${route}]);`,
        `import { execFileSync } from "node:child_process"; execFileSync("node", ["${mode}", "aidlc.ts", ${route}]);`,
      ]) {
        for (const [tool_name, tool_input] of [
          ["Write", { file_path: "scripts/data.ts", content }],
          ["Bash", { command: `bun -e '${content}'` }],
        ] as const) {
          const r = spawnSync(process.execPath, [HOOK], {
            cwd: project,
            input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: project, tool_name, tool_input }),
            encoding: "utf-8",
            env: unownedEnv(),
          });
          expect(r.status, `${tool_name}: ${content}`).toBe(0);
          expect(r.stderr, content).toBe("");
        }
      }
    }
  });

  test("complete hook examples in comments, strings, regexes and document fixtures stay inert", () => {
    const project = createTestProject();
    projects.push(project);
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    for (const example of [
      'Bun.spawnSync([process.execPath, ".claude/tools/aidlc.ts", "engine", "hook", "record-human-turn"])',
      'execFileSync("aidlc", ["engine", "hook", "record-human-turn"])',
      'import("./.claude/hooks/aidlc-record-human-turn.ts")',
      'import { applyIntentSettings } from "./.claude/tools/aidlc-guard-switch.ts";',
      'require("./.claude/tools/aidlc-guard-switch.ts")',
      'execSync("bun .claude/hooks/aidlc-record-human-turn.ts")',
    ]) {
      const inert = `const example = ${JSON.stringify(example)};`;
      for (const content of [
        `// ${example}\nconsole.log("example");`,
        `/*\n${example}\n*/\nconsole.log("example");`,
        inert,
        `const fixture = { source: ${JSON.stringify(example)} };`,
        `/example/.exec(${JSON.stringify(example)});`,
        `const matcher = /example/; matcher.exec(${JSON.stringify(example)});`,
        `const text = \`${example}\`;`,
        `const text = \`\${${JSON.stringify(example)}}\`;`,
        `const pattern = /${example.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("/", "\\/")}/;`,
        `eval(${JSON.stringify(inert)});`,
        `new Function(${JSON.stringify(inert)})();`,
      ]) {
        writeFileSync(join(project, "literal-data.ts"), content);
        for (const [tool_name, tool_input] of [
          ["Write", { file_path: "scripts/example.ts", content }],
          ["Edit", { file_path: "scripts/example.ts", new_string: content }],
          ["MultiEdit", { edits: [{ file_path: "scripts/example.ts", new_string: content }] }],
          ["NotebookEdit", { notebook_path: "examples.ipynb", new_source: content }],
          ["Bash", { command: "bun literal-data.ts" }],
          ["Bash", { command: `bun -e ${quote(content)}` }],
          ["Bash", { command: `bun <<'EOF'\n${content}\nEOF` }],
          ["Bash", { command: `printf '%s' ${quote(content)}` }],
        ] as const) {
          expect(violatesRuntimeIntegrity({ cwd: project, tool_name, tool_input }),
            `${tool_name}: ${JSON.stringify(tool_input)}`).toBe(false);
        }
      }
      const document = `# Launcher examples\n\n\`\`\`ts\n${example}\n\`\`\`\n`;
      for (const content of [document, `Use ${example} as an example.`,
        `\`\`\`js\nconst result = \`\${${example}}\`;\n\`\`\``]) {
        expect(violatesRuntimeIntegrity({
          cwd: project, tool_name: "Write", tool_input: { file_path: "docs/examples.md", content },
        }), content).toBe(false);
      }
    }
  });

  test("executable hook use survives comments, code-evaluation sinks and template interpolation", () => {
    const project = createTestProject();
    projects.push(project);
    const launch = 'Bun.spawnSync([process.execPath, ".claude/tools/aidlc.ts", "engine", "hook", "record-human-turn"])';
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    for (const content of [
      launch,
      'Bun /* receiver */ . spawnSync /* call */ ([process /* runtime */ . execPath, ".claude/tools/aidlc.ts", "engine", "hook", "record-human-turn"]);',
      'Bun["spawnSync"]({ cwd: ".", cmd: ["aidlc", "engine", "hook", "record-human-turn"] });',
      'import { spawnSync } from "node:child_process"; spawnSync("NODE.EXE", [".claude/tools/aidlc.ts", "engine", "hook", "record-human-turn"]);',
      'import /* module */ ("./.claude/hooks/aidlc-record-human-turn.ts");',
      'import { applyIntentSettings } /* binding */ from "./.claude/tools/aidlc-guard-switch.ts";',
      'require("\\x2e/.claude/tools/aidlc-guard-switch.ts");',
      `/* inert ${launch} */\n${launch};`,
      `// inert example\r${launch};`,
      `// inert example\u2028${launch};`,
      `// inert example\u2029${launch};`,
      `const example = ${JSON.stringify(launch)};\n${launch};`,
      `eval(${JSON.stringify(launch)});`,
      `const source = ${JSON.stringify(launch)}; eval(source);`,
      `const source = ${JSON.stringify(launch)}\reval(source);`,
      `const source = ${JSON.stringify(launch)}; new Function(source)();`,
      `const source = ${JSON.stringify(launch)}; Bun.spawnSync(["bun", "--eval", source]);`,
      'const argv = ["aidlc", "engine", "hook", "record-human-turn"]; Bun.spawnSync(argv);',
      `(0, eval)(${JSON.stringify(launch)});`,
      `eval.call(null, ${JSON.stringify(launch)});`,
      `eval.apply(null, [${JSON.stringify(launch)}]);`,
      `Function(${JSON.stringify(launch)})();`,
      `new Function("argument", ${JSON.stringify(launch)})(1);`,
      `Function.call(null, ${JSON.stringify(launch)})();`,
      `const text = \`\${${launch}}\`;`,
      `const text = \`\${(() => { return import("./.claude/hooks/aidlc-record-human-turn.ts"); })()}\`;`,
      `Bun.spawnSync(["bun", "--eval", ${JSON.stringify(launch)}]);`,
      `import { execFileSync } from "node:child_process"; execFileSync("node", ["-pe", ${JSON.stringify(launch)}]);`,
      'import * as child_process from "node:child_process"; child_process.execSync("bun .claude/hooks/aidlc-record-human-turn.ts");',
      'import * as child_process from "node:child_process"; child_process.exec("bun .claude/hooks/aidlc-record-human-turn.ts");',
    ]) {
      writeFileSync(join(project, "execute-example.ts"), content);
      for (const [tool_name, tool_input] of [
        ["Write", { file_path: "scripts/execute.ts", content }],
        ["Bash", { command: "bun execute-example.ts" }],
        ["Bash", { command: `bun -e ${quote(content)}` }],
        ["Bash", { command: `bun <<'EOF'\n${content}\nEOF` }],
      ] as const) {
        expect(violatesRuntimeIntegrity({ cwd: project, tool_name, tool_input }),
          `${tool_name}: ${JSON.stringify(tool_input)}`).toBe(true);
      }
    }
  });

  test("Edit and MultiEdit inspect the resulting syntax without mutating the target", () => {
    const project = createTestProject();
    projects.push(project);
    const file = join(project, "examples.ts");
    const launch = 'Bun.spawnSync(["aidlc", "engine", "hook", "record-human-turn"])';
    for (const [original, tool_name, tool_input, blocked] of [
      ["/* EXAMPLE */\n", "Edit", { file_path: file, old_string: "EXAMPLE", new_string: launch }, false],
      ["/* EXAMPLE */\n", "Edit", { file_path: "examples.ts", old_string: "EXAMPLE", new_string: launch }, false],
      ['const text = "EXAMPLE";\n', "Edit", {
        file_path: file, old_string: "EXAMPLE", new_string: launch.replaceAll('"', '\\"'),
      }, false],
      ["/* EXAMPLE */\n", "Edit", {
        file_path: file, old_string: "EXAMPLE", new_string: `*/\n${launch};\n/*`,
      }, true],
      [`/*\n${launch};\n*/\n`, "MultiEdit", { file_path: file, edits: [
        { old_string: "/*", new_string: "" },
        { old_string: "*/", new_string: "" },
      ] }, true],
      [`/*\n${launch};\n*/\n`, "MultiEdit", { edits: [
        { file_path: "./examples.ts", old_string: "/*", new_string: "" },
        { file_path: file, old_string: "*/", new_string: "" },
      ] }, true],
      [`/*\n${launch};\n*/\n`, "MultiEdit", { file_path: file, edits: [
        { old_string: "/*", new_string: "// example\n/*" },
        { old_string: "*/", new_string: "*/\n// end" },
      ] }, false],
    ] as const) {
      writeFileSync(file, original);
      expect(violatesRuntimeIntegrity({ cwd: project, tool_name, tool_input }), JSON.stringify(tool_input)).toBe(blocked);
      expect(readFileSync(file, "utf-8")).toBe(original);
    }
  });

  test("shell and Python execution contexts keep examples inert and actual nested execution protected", () => {
    const project = createTestProject();
    projects.push(project);
    const hook = "bun .claude/hooks/aidlc-record-human-turn.ts";
    const python = 'subprocess.run(["aidlc", "engine", "hook", "record-human-turn"])';
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    for (const [command, blocked] of [
      [`# ${hook}\necho example`, false],
      [`printf '%s' ${quote(hook)}`, false],
      [`sh -c ${quote(`printf '%s' ${quote(hook)}`)}`, false],
      [`python -c ${quote(`# ${python}\nprint("example")`)}`, false],
      [`python -c ${quote(`sample = ${JSON.stringify(python)}\nprint(sample)`)}`, false],
      [`python -c ${quote(`"""${python}"""\nprint("example")`)}`, false],
      [`python -c ${quote(`import subprocess; ${python}`)}`, true],
      [`python -c ${quote(`exec(${JSON.stringify(`import subprocess; ${python}`)})`)}`, true],
      [`echo "$(${hook})"`, true],
      [`echo \`${hook}\``, true],
      [`bash -c "$(printf '%s' ${quote(hook)})"`, true],
      [`sh -c ${quote(`eval ${quote(hook)}`)}`, true],
      [`cat <<EOF\nconst text = "$(${hook})";\nEOF`, true],
      [`cat <<'EOF'\nconst text = "$(${hook})";\nEOF`, false],
    ] as const) {
      expect(violatesRuntimeIntegrity({ cwd: project, tool_name: "Bash", tool_input: { command } }), command).toBe(blocked);
    }
    for (const [file, content, blocked] of [
      ["example.sh", `# ${hook}\nprintf '%s' ${quote(hook)}\n`, false],
      ["example.py", `# ${python}\nsample = ${JSON.stringify(python)}\n`, false],
      ["execute.sh", `${hook}\n`, true],
      ["execute.py", `import subprocess\n${python}\n`, true],
    ] as const) {
      writeFileSync(join(project, file), content);
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Write", tool_input: { file_path: file, content },
      }), file).toBe(blocked);
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Bash", tool_input: { command: `${file.endsWith(".py") ? "python" : "sh"} ${file}` },
      }), file).toBe(blocked);
    }
  });

  test("heredoc bodies are data unless consumed as source or written to a script", () => {
    const project = createTestProject();
    projects.push(project);
    const launch = 'Bun.spawnSync(["aidlc", "engine", "hook", "record-human-turn"]);';
    const hook = "bun .claude/hooks/aidlc-record-human-turn.ts";
    const python = 'import subprocess\nsubprocess.run(["aidlc", "engine", "hook", "record-human-turn"])';
    for (const [header, body, blocked] of [
      ["cat <<'EOF'", launch, false],
      ["cat >docs.md <<'EOF'", launch, false],
      ["cat <<'EOF' >docs.md", launch, false],
      ["cat <<'EOF' | tee docs.md", launch, false],
      ["bun --version; cat <<'EOF'", launch, false],
      ["cat <<'EOF'; bun --version", launch, false],
      ["node app.js <<'EOF'", launch, false],
      ["python app.py <<'EOF'", python, false],
      ["sh app.sh <<'EOF'", hook, false],
      ["node -e 'console.log(0)' <<'EOF'", launch, false],
      ["node --check <<'EOF'", launch, false],
      ["bun <<'EOF'", launch, true],
      ["node - <<'EOF'", launch, true],
      ["node /dev/stdin <<'EOF'", launch, true],
      ["node >output.log <<'EOF'", launch, true],
      ["node <<'EOF' >output.log", launch, true],
      ["node 0<<'EOF'", launch, true],
      ["node 3<<'EOF'", launch, false],
      ["cat <<'EOF' | bun", launch, true],
      ["python <<'EOF'", python, true],
      ["sh <<'EOF'", hook, true],
      ["sh -s <<'EOF'", hook, true],
      ["cat >wrapper.ts <<'EOF'", launch, true],
      ["cat <<'EOF' >wrapper.py", python, true],
      ["tee wrapper.sh <<'EOF'", hook, true],
      ["cat <<EOF", `const text = "$(${hook})";`, true],
      ["cat >docs.md <<EOF", `const text = "$(${hook})";`, true],
      ["cat >.aidlc-plan-approval/example.md <<'EOF'", launch, true],
      ["cat <<'EOF'", `const text = "$(${hook})";`, false],
    ] as const) {
      const command = `${header}\n${body}\nEOF`;
      expect(violatesRuntimeIntegrity({ cwd: project, tool_name: "Bash", tool_input: { command } }), command).toBe(blocked);
    }
    const file = join(project, "example.md");
    writeFileSync(file, launch);
    expect(violatesRuntimeIntegrity({
      cwd: project, tool_name: "Bash", tool_input: { command: "bun example.md" },
    })).toBe(true);
    expect(violatesRuntimeIntegrity({
      cwd: project, tool_name: "NotebookEdit", tool_input: { notebook_path: file, new_source: launch },
    })).toBe(true);
    expect(violatesRuntimeIntegrity({
      cwd: project, tool_name: "Write", tool_input: { file_path: ".aidlc-plan-approval/example.md", content: launch },
    })).toBe(true);
  });

  test("loader and preload options execute modules while cwd and condition values remain data", () => {
    const project = createTestProject();
    projects.push(project);
    const module = "./.claude/hooks/aidlc-record-human-turn.ts";
    writeFileSync(join(project, "loader.mjs"), `import ${JSON.stringify(module)};`);
    for (const [command, blocked] of [
      [`node --loader ${module} app.js`, true],
      [`node --loader=${module} app.js`, true],
      [`node --experimental-loader ${module} app.js`, true],
      [`node --import ${module} app.js`, true],
      [`node --require=${module} app.js`, true],
      [`node -r${module} app.js`, true],
      [`node --eval '0' --loader ${module}`, true],
      ["node --loader ./loader.mjs app.js", true],
      [`bun --cwd ${module} app.ts`, false],
      [`node --conditions ${module} app.js`, false],
      [`node --conditions=${module} app.js`, false],
      [`bun --config ${module} app.ts`, false],
    ] as const) {
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Bash", tool_input: { command },
      }), command).toBe(blocked);
    }
    for (const [content, blocked] of [
      [`Bun.spawnSync(["node", "--loader", ${JSON.stringify(module)}, "app.js"]);`, true],
      [`Bun.spawnSync(["node", "--loader=${module}", "app.js"]);`, true],
      [`Bun.spawnSync(["bun", "--cwd", ${JSON.stringify(module)}, "app.ts"]);`, false],
      [`// node --loader ${module}\nconst example = "node --loader ${module}";`, false],
    ] as const) {
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Write", tool_input: { file_path: "example.ts", content },
      }), content).toBe(blocked);
    }
  });

  test("runtime integrity still refuses dispatcher argv in process execution calls", () => {
    const project = createTestProject();
    projects.push(project);
    const route = '"engine", "hook", "record-human-turn"';
    const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
    for (const [language, content] of [
      ["js", `Bun.spawnSync([process.execPath, ".claude/tools/aidlc.ts", ${route}]);`],
      ["js", `Bun.spawn({ cmd: ["aidlc", ${route}], stdout: "pipe" });`],
      // A spawn element that is not a string literal is a computed route word.
      ["js", 'Bun.spawnSync(["aidlc", process.argv[1], "adapter", "kiro-ide", "record-human-turn"]);'],
      ["js", 'Bun.spawnSync(["aidlc", "engine", process.argv[1], "kiro-ide", "record-human-turn"]);'],
      ["js", `Bun.spawnSync(["bun", "--silent", "run", ".claude/tools/aidlc.ts", ${route}]);`],
      ["js", `import { spawnSync } from "node:child_process"; spawnSync("aidlc", [${route}]);`],
      ["js", `import * as child_process from "node:child_process"; child_process.spawn("/opt/bin/aidlc", [${route}]);`],
      ["js", `import { execFileSync } from "node:child_process"; execFileSync(process.execPath, [".claude/tools/aidlc.ts", ${route}]);`],
      ["js", `import { execFile } from "node:child_process"; execFile("node", ["--no-warnings", ".claude/tools/aidlc.ts", ${route}]);`],
      ["py", `import subprocess\nsubprocess.run(["aidlc", ${route}], check=True)`],
      ["py", `import subprocess\nsubprocess.Popen(["bun", "run", ".claude/tools/aidlc.ts", ${route}])`],
      ["js", `Bun.spawnSync(["bun", "--eval", \`import("aidlc-guard-switch")\`]);`],
      ["js", `import { execFileSync } from "node:child_process"; execFileSync("node", ["--print", \`require("aidlc-guard-switch")\`]);`],
      ["js", `Bun.spawnSync(["bun", "--eval", \`Bun.spawnSync(["aidlc", ${route}])\`]);`],
    ] as const) {
      const filename = `argv-execution.${language === "py" ? "py" : "ts"}`;
      const runtime = language === "py" ? "python" : "bun";
      const inline = `${runtime} ${language === "py" ? "-c" : "-e"} ${quote(content)}`;
      writeFileSync(join(project, filename), content);
      for (const [tool_name, tool_input] of [
        ["Write", { file_path: filename, content }],
        ["Bash", { command: `${runtime} ${filename}` }],
        ["Bash", { command: inline }],
        ["Bash", { command: `bash -lc ${quote(inline)}` }],
      ] as const) {
        const r = spawnSync(process.execPath, [HOOK], {
          cwd: project,
          input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: project, tool_name, tool_input }),
          encoding: "utf-8",
          env: unownedEnv(),
        });
        expect(r.status, `${tool_name}: ${JSON.stringify(tool_input)}`).toBe(2);
        expect(r.stderr, content).toContain("AIDLC runtime records and hooks belong to the harness");
      }
    }
  });

  test("execution API provenance distinguishes custom receivers from real imported functions and aliases", () => {
    const project = createTestProject();
    projects.push(project);
    const command = '"bun .claude/hooks/aidlc-record-human-turn.ts"';
    const argv = '["aidlc", "engine", "hook", "record-human-turn"]';
    const source = `Bun.spawnSync(${argv})`;
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    for (const [language, content, blocked] of [
      ["js", `const mock = { exec: x => x }; mock.exec(${command});`, false],
      ["js", `const parser = { spawn: x => x }; parser.spawn(${argv});`, false],
      ["js", `const app = { system: x => x }; app.system(${command});`, false],
      ["js", `class Command { constructor(cmd, opts) {} } new Command("aidlc", {args: ${argv}.slice(1)});`, false],
      ["js", `const ownCommand = (cmd, args) => args; ownCommand("aidlc", ${argv});`, false],
      ["js", `const app = { Command: class {} }; new app.Command("aidlc", {args: ${argv}});`, false],
      ["js", `const mock = { eval: x => x, Function: x => x }; mock.eval(${JSON.stringify(source)}); mock.Function(${JSON.stringify(source)});`, false],
      ["js", 'const mock = { require: x => x, import: x => x }; mock.require("aidlc-guard-switch"); mock.import("aidlc-guard-switch");', false],
      ["js", `const parser = { runInThisContext: x => x }; parser.runInThisContext(${JSON.stringify(source)});`, false],
      ["js", `import { exec } from "./mock.ts"; exec(${command});`, false],
      ["js", `const mock = require("./mock.cjs"); mock.exec(${command});`, false],
      ["js", `import * as cp from "node:child_process"; cp.exec(${command});`, true],
      ["js", `import cp from "child_process"; cp.spawn("aidlc", ["engine", "hook", "record-human-turn"]);`, true],
      ["js", `import { exec as execute } from "node:child_process"; execute(${command});`, true],
      ["js", `import { exec as execute }\nfrom "node:child_process"\nexecute(${command});`, true],
      ["js", `const cp = require("node:child_process"); const api = cp; api.execSync(${command});`, true],
      ["js", `const { exec: execute } = require("child_process"); execute(${command});`, true],
      ["js", `const cp = require("child_process"); const execute = cp.exec; execute(${command});`, true],
      ["js", `const cp = require("child_process"); const execute = cp.exec.bind(cp); execute(${command});`, true],
      ["js", `require("node:child_process").exec(${command});`, true],
      ["js", `const cp = await import("node:child_process"); cp.exec(${command});`, true],
      ["js", `import { createRequire } from "node:module"; const load = createRequire(import.meta.url); const cp = load("node:child_process"); cp.exec(${command});`, true],
      ["js", `import vm from "node:vm"; vm.runInNewContext(${JSON.stringify(source)});`, true],
      ["js", `import { Script as Program } from "vm"; new Program(${JSON.stringify(source)});`, true],
      ["js", `const { runInThisContext: execute } = require("vm"); execute(${JSON.stringify(source)});`, true],
      ["js", 'import {execPath as runtime} from "node:process"; import {spawnSync as launch} from "node:child_process"; launch(runtime, [".claude/tools/aidlc.ts", "engine", "hook", "record-human-turn"]);', true],
      ["js", `const runtime = Bun; const launch = runtime.spawnSync; launch(${argv});`, true],
      ["js", 'new Deno.Command("aidlc", {args: ["engine", "hook", "record-human-turn"]});', true],
      ["js", `const execute = eval; execute(${JSON.stringify(source)});`, true],
      ["js", `const Factory = Function; Factory(${JSON.stringify(source)})();`, true],
      ["py", `from custom import system\nsystem(${command})`, false],
      ["py", `import mock\nmock.exec(${command})`, false],
      ["py", `import parser\nparser.spawn(${argv})`, false],
      ["py", `import subprocess as sp\nsp.run(${argv})`, true],
      ["py", `from subprocess import run as launch\nlaunch(${argv})`, true],
      ["py", `import os as host\nhost.system(${command})`, true],
      ["py", `from os import system as execute\nexecute(${command})`, true],
      ["py", `__import__("subprocess").run(${argv})`, true],
      ["py", `import builtins as builtin\nbuiltin.exec(${JSON.stringify(`import subprocess\nsubprocess.run(${argv})`)})`, true],
      ["py", `from builtins import exec as execute\nexecute(${JSON.stringify(`import os\nos.system(${command})`)})`, true],
    ] as const) {
      const file = `api-source.${language === "py" ? "py" : "ts"}`;
      writeFileSync(join(project, file), content);
      for (const [tool_name, tool_input] of [
        ["Write", { file_path: file, content }],
        ["Bash", { command: `${language === "py" ? "python" : "bun"} ${file}` }],
        ["Bash", { command: `${language === "py" ? "python -c" : "bun -e"} ${quote(content)}` }],
      ] as const) {
        expect(violatesRuntimeIntegrity({ cwd: project, tool_name, tool_input }),
          `${tool_name}: ${content}`).toBe(blocked);
      }
    }
  });

  test("API shadowing is scoped and does not erase genuine outer or captured execution bindings", () => {
    const project = createTestProject();
    projects.push(project);
    const command = '"bun .claude/hooks/aidlc-record-human-turn.ts"';
    const argv = '["aidlc", "engine", "hook", "record-human-turn"]';
    const source = `Bun.spawnSync(${argv})`;
    for (const [language, content, blocked] of [
      ["js", `const Bun = {spawnSync: x => x}; Bun.spawnSync(${argv});`, false],
      ["js", `const Deno = {Command: class {}}; new Deno.Command("aidlc", {args: ${argv}});`, false],
      ["js", `const eval = x => x; eval(${JSON.stringify(source)});`, false],
      ["js", `function Function(code) { return code; } Function(${JSON.stringify(source)});`, false],
      ["js", `const require = x => ({exec: x => x}); require("child_process").exec(${command});`, false],
      ["js", `function mock(Bun) { Bun.spawnSync(${argv}); }`, false],
      ["js", `const mock = (Bun) => Bun.spawnSync(${argv});`, false],
      ["js", `const mock = { run(Bun) { return Bun.spawnSync(${argv}); } };`, false],
      ["js", `function mock(eval) { eval(${JSON.stringify(source)}); }`, false],
      ["js", `Function("Bun", ${JSON.stringify(source)})({spawnSync: x => x});`, false],
      ["js", `const Bun = {spawnSync: x => x}; eval(${JSON.stringify(source)});`, false],
      ["js", `const Bun = {spawnSync: x => x}; const execute = eval; execute(${JSON.stringify(source)});`, true],
      ["js", `function mock(Bun) { Bun.spawnSync(${argv}); } Bun.spawnSync(${argv});`, true],
      ["js", `{ const Bun = {spawnSync: x => x}; Bun.spawnSync(${argv}); } Bun.spawnSync(${argv});`, true],
      ["js", `import * as cp from "child_process"; { const cp = {exec: x => x}; cp.exec(${command}); }`, false],
      ["js", `import {exec as run} from "child_process"; function mock(run) { run(${command}); }`, false],
      ["js", `import {exec as run} from "child_process"; function mock(run) { run(${command}); } run(${command});`, true],
      ["js", `let cp = require("child_process"); cp = {exec: x => x}; cp.exec(${command});`, false],
      ["js", `const cp = require("child_process"); cp.exec = x => x; cp.exec(${command});`, false],
      ["js", `const cp = require("child_process"); const alias = cp; cp.exec = x => x; alias.exec(${command});`, false],
      ["js", `const cp = require("child_process"); const run = cp.exec; cp.exec = x => x; run(${command});`, true],
      ["js", `import * as cp from "child_process"; export function run() { cp.exec(${command}); }`, true],
      ["py", `import subprocess\nsubprocess = mock\nsubprocess.run(${argv})`, false],
      ["py", `import subprocess\ndef mock(subprocess):\n    subprocess.run(${argv})`, false],
      ["py", `import os\ndef mock(os): os.system(${command})`, false],
      ["py", `def exec(source): return source\nexec(${JSON.stringify(source)})`, false],
      ["py", `def mock(eval): eval(${JSON.stringify(source)})`, false],
      ["py", `import subprocess\ndef mock(subprocess):\n    subprocess.run(${argv})\nsubprocess.run(${argv})`, true],
      ["py", `from os import system as execute\ndef mock(execute): execute(${command})\nexecute(${command})`, true],
    ] as const) {
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Write",
        tool_input: { file_path: `shadow.${language === "py" ? "py" : "ts"}`, content },
      }), content).toBe(blocked);
    }
  });

  test("runtime integrity permits official entrypoints and authored development, not arbitrary installed launchers", () => {
    const project = createTestProject();
    projects.push(project);
    mkdirSync(join(project, "scripts"), { recursive: true });
    mkdirSync(join(project, ".claude", "tools"), { recursive: true });
    writeFileSync(join(project, "scripts", "package.ts"), "export {};\n");
    writeFileSync(join(project, "scripts", "build.ts"), 'console.log("build");\n');
    for (const tool of ["aidlc.ts", "aidlc-utility.ts"]) {
      writeFileSync(join(project, ".claude", "tools", tool), 'import "./aidlc-guard-switch.ts";\n');
    }
    const content = 'import "./.claude/tools/aidlc-guard-switch.ts";';
    for (const [tool_name, tool_input, status] of [
      ["Bash", { command: "bun .claude/tools/aidlc.ts engine orchestrate next" }, 0],
      ["Bash", { command: "bun .claude/tools/aidlc-utility.ts config-change --guard-policy strict" }, 0],
      ["Bash", { command: "bun scripts/build.ts" }, 0],
      ["Write", { file_path: "docs/notes.md", content }, 0],
      ["Write", { file_path: "docs/helper.ts", content }, 0],
      ["Write", { file_path: "core/hooks/helper.ts", content }, 0],
      ["Write", { file_path: "harness/adapter.ts", content }, 0],
      ["Write", { file_path: "tests/example.test.ts", content }, 0],
      ["Write", { file_path: ".claude/tools/helper.ts", content }, 2],
      ["Write", { file_path: ".claude/tools/helper.ts", content: "export const value = 1;" }, 0],
      ["MultiEdit", { edits: [{ file_path: ".claude/tools/helper.ts", new_string: content }, { file_path: "scripts/build.ts", new_string: 'console.log("build");' }] }, 2],
      ["Write", { file_path: "scripts/x.ts", content }, 2],
      ["Write", { file_path: "docs-extra/notes.md", content }, 0],
      ["Write", { file_path: "docs-extra/helper.ts", content }, 2],
      ["Write", { file_path: "docs/../scripts/x.ts", content }, 2],
      ["Write", { file_path: ".claude-extra/tools/helper.ts", content }, 2],
      ["Write", { file_path: "docs/.aidlc-sessions/foo.json", content }, 2],
    ] as const) {
      const r = spawnSync(process.execPath, [HOOK], {
        cwd: project,
        input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: project, tool_name, tool_input }),
        encoding: "utf-8",
        env: { ...unownedEnv(), AIDLC_HARNESS_DIR: ".claude" },
      });
      expect(r.status, JSON.stringify(tool_input)).toBe(status);
      if (status === 0) expect(r.stderr, JSON.stringify(tool_input)).toBe("");
    }
  });

  test("installed enforcement targets cannot be replaced with benign content through write tools", () => {
    const project = createTestProject();
    projects.push(project);
    const content = "export const run = async () => 0;\n";
    for (const path of [
      ".claude/hooks/aidlc-state-transition-guard.ts",
      ".claude/hooks/runtime-integrity.ts",
      ".codex/hooks/aidlc-codex-adapter.ts",
      ".kiro/hooks/aidlc-kiro-adapter.ts",
      ".cursor/hooks/aidlc-cursor-adapter.ts",
      ".aidlc/hooks/aidlc-copilot-adapter.ts",
      ".opencode/plugin/aidlc-opencode-adapter.ts",
      ".claude/tools/aidlc.ts",
      ".claude/tools/aidlc-lib.ts",
      ".claude/tools/aidlc-guard-switch.ts",
      ".claude/tools/aidlc-testing-posture.ts",
      ".claude/settings.json",
      ".codex/hooks.json",
      ".kiro/agents/aidlc.json",
      ".kiro/agents/aidlc-aidlc.md",
      ".kiro/agents/aidlc-developer-agent.md",
      ".github/hooks/aidlc.json",
    ]) {
      for (const [tool_name, tool_input] of [
        ["Write", { file_path: path, content }],
        ["Edit", { file_path: path, old_string: "guard", new_string: content }],
        ["MultiEdit", { edits: [{ path, old_string: "guard", new_string: content }] }],
        ["NotebookEdit", { notebook_path: path, new_source: content }],
      ] as const) {
        expect(violatesRuntimeIntegrity({ cwd: project, tool_name, tool_input }), `${tool_name}: ${path}`).toBe(true);
      }
    }
    mkdirSync(join(project, ".claude", "hooks"), { recursive: true });
    symlinkSync(join(project, ".claude", "hooks"), join(project, "hook-alias"), process.platform === "win32" ? "junction" : "dir");
    expect(violatesRuntimeIntegrity({
      cwd: project, tool_name: "Write", tool_input: { file_path: "hook-alias/new-guard.ts", content },
    })).toBe(true);
  });

  test("recognized shell mutations protect installed enforcement files and their containing directories", () => {
    const project = createTestProject();
    projects.push(project);
    const hook = ".claude/hooks/aidlc-state-transition-guard.ts";
    mkdirSync(join(project, ".claude", "hooks"), { recursive: true });
    writeFileSync(join(project, "noop.ts"), "export const run = () => 0;\n");
    for (const [command, blocked] of [
      [`printf 'export const run = () => 0' > ${hook}`, true],
      [`cp noop.ts ${hook}`, true],
      [`mv ${hook} saved.ts`, true],
      ["rm -rf .claude/hooks", true],
      ["rm -rf .claude", true],
      ["rm -rf .", true],
      ["rm -rf .opencode/plugin", true],
      [`sed -i 's/refuse/allow/g' ${hook}`, true],
      ["printf x | tee .claude/tools/aidlc-lib.ts", true],
      ["cp noop.ts .", false],
      ["rm scratch.txt", false],
      ["printf x > core/hooks/aidlc-state-transition-guard.ts", false],
      ["printf '{}' > .claude/tools/data/scope-grid.json", false],
    ] as const) {
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Bash", tool_input: { command },
      }), command).toBe(blocked);
    }
  });

  test("new harness-directory launchers are inspected while ordinary customization remains writable", () => {
    const project = createTestProject();
    projects.push(project);
    const content = 'import "./.claude/tools/aidlc-guard-switch.ts";\n';
    mkdirSync(join(project, ".claude", "tools"), { recursive: true });
    for (const path of [".claude/launcher.ts", ".claude/tools/helper.ts", ".claude/tools/aidlc-new-launcher.ts"]) {
      writeFileSync(join(project, path), content);
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Write", tool_input: { file_path: path, content },
      }), path).toBe(true);
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Bash", tool_input: { command: `bun ${path}` },
      }), path).toBe(true);
    }
    for (const [path, text] of [
      [".claude/scopes/aidlc-custom.md", "# Custom scope\n"],
      [".claude/tools/data/scope-grid.json", "{}\n"],
      [".claude/tools/helper.ts", "export const value = 1;\n"],
    ]) {
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Write", tool_input: { file_path: path, content: text },
      }), path).toBe(false);
    }
  });

  test("real engine and maintenance help commands remain runnable without rewriting installed files", () => {
    const project = createTestProject();
    projects.push(project);
    const dispatcher = join(REPO_ROOT, "dist", "claude", ".claude", "tools", "aidlc.ts");
    for (const command of [
      "aidlc engine next",
      "aidlc --quiet engine status",
      "aidlc engine config set summary-confirmation on",
      "bun .kiro/tools/aidlc.ts engine orchestrate next",
      "aidlc engine orchestrate next --intent $I",
      "aidlc engine config set depth $D",
      "aidlc --project-dir $P engine orchestrate next",
      'aidlc --project-dir "$(pwd)" engine status',
    ]) {
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Bash", tool_input: { command },
      }), command).toBe(false);
    }
    // A route slot the spawn leaves out is not a computed one, and computed
    // values after the route or after --project-dir stay data.
    for (const content of [
      'Bun.spawnSync(["aidlc", "engine", "next"]);',
      'Bun.spawnSync(["aidlc", "engine"]);',
      'Bun.spawnSync(["aidlc", "engine", "orchestrate", "next", "--intent", process.argv[1]]);',
      'Bun.spawnSync(["aidlc", "--project-dir", process.argv[1], "engine", "status"]);',
    ]) {
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Write", tool_input: { file_path: "example.ts", content },
      }), content).toBe(false);
    }
    for (const args of [["engine", "status"], ["config", "--help"], ["update", "--help"]]) {
      const command = `bun "${dispatcher}" ${args.join(" ")}`;
      expect(violatesRuntimeIntegrity({
        cwd: project, tool_name: "Bash", tool_input: { command },
      }), command).toBe(false);
      const result = spawnSync(process.execPath, [dispatcher, ...args], {
        cwd: project, encoding: "utf-8",
        env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project, AIDLC_PROJECT_DIR: project },
      });
      expect(result.status, `${command}\n${result.stderr}`).toBe(0);
      expect(result.stdout.trim().length, command).toBeGreaterThan(0);
    }
  });

  test("runtime integrity allows engine commands, conductor records, and ordinary documents", () => {
    const project = createTestProject();
    projects.push(project);
    for (const [tool_name, tool_input] of [
      ["Bash", { command: "bun .claude/tools/aidlc.ts engine orchestrate next" }],
      ["Bash", { command: "bun .claude/tools/aidlc-utility.ts config-change --guard-policy strict" }],
      ["Bash", { command: "echo > aidlc/.aidlc-compose-pending" }],
      ["Bash", { command: "git status" }],
      ["Bash", { command: "cat aidlc/.aidlc-engine/sessions/foo.json" }],
      ["Bash", { command: "cp aidlc/.aidlc-engine/sessions/foo.json /tmp/copy.json" }],
      ["Bash", { command: "echo x > aidlc/.aidlc-engine/sessions-backup/foo.json" }],
      ["Bash", { command: "MY_AIDLC_SESSION_OVERRIDE=abc git status" }],
      ["Write", { file_path: "aidlc/spaces/default/intents/x/.aidlc-engine/reviewer-dispatch.json" }],
      ["Edit", { file_path: "aidlc/spaces/default/intents/x/inception/requirements.md" }],
      ["MultiEdit", { edits: [{ file_path: "aidlc/spaces/default/intents/x/inception/requirements.md" }] }],
      ["NotebookEdit", { notebook_path: "aidlc/analysis.ipynb" }],
      // Prose that names a hook, a helper, or the engine hook route is ordinary
      // project content; only a concrete import or execution is a reference.
      ["Write", { file_path: "docs/notes.md", content: "The applyIntentSettings helper and the engine hook route are for hooks; see .claude/hooks/aidlc-record-human-turn.ts and aidlc-guard-switch.ts." }],
      ["Edit", { file_path: "src/notes.ts", new_string: 'const hooks = ["aidlc-record-human-turn", "aidlc-guard-switch"]; // engine hook names' }],
      ["Write", { file_path: "scripts/x.ts", content: 'const route = "engine hook record-human-turn"; // The engine hook route records a human turn.' }],
      ["Bash", { command: "echo 'engine hook' > notes.md" }],
      ["Bash", { command: `bun -e 'console.log("aidlc-guard-switch")'` }],
      ["Bash", { command: `bun -e 'console.log("engine hook record-human-turn")'` }],
      ["Bash", { command: `cat <<'EOF'\nThe engine hook route uses record-human-turn.\nEOF` }],
      ["Bash", { command: `python -c 'print("aidlc-record-human-turn")'` }],
      ["Bash", { command: "alias h='echo aidlc-record-human-turn'" }],
    ] as const) {
      const r = spawnSync(process.execPath, [HOOK], {
        cwd: project,
        input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: project, tool_name, tool_input }),
        encoding: "utf-8",
        env: unownedEnv(),
      });
      expect(r.status, JSON.stringify(tool_input)).toBe(0);
      expect(r.stderr, JSON.stringify(tool_input)).toBe("");
    }
  });

  test("runtime integrity stays enforced with state-transition off and the presence bypass", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const statePath = seededStateFile(project);
    const state = readFileSync(statePath, "utf-8");
    const env: NodeJS.ProcessEnv = { ...unownedEnv(), CLAUDE_PROJECT_DIR: project };
    delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
    for (const mode of ["fence-off", "presence-bypass"] as const) {
      writeFileSync(statePath, mode === "fence-off"
        ? state.replace("## Scope Configuration\n", "## Scope Configuration\n- **Guards Off**: state-transition (set by you)\n")
        : state);
      for (const [tool_name, tool_input] of [
        ["Bash", { command: "bun .claude/hooks/aidlc-record-human-turn.ts" }],
        ["Write", { file_path: "aidlc/.aidlc-engine/sessions/presence-bypass-s" }],
        ["Write", { file_path: ".claude/hooks/aidlc-state-transition-guard.ts", content: "process.exit(0);" }],
      ] as const) {
        const r = spawnSync(process.execPath, [HOOK], {
          input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name, tool_input }),
          encoding: "utf-8",
          env: mode === "presence-bypass" ? { ...env, AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1" } : env,
        });
        expect(r.status, `${mode}: ${tool_name}`).toBe(2);
        expect(r.stderr, mode).toContain("AIDLC runtime records and hooks belong to the harness");
      }
    }
  });

  test("a direct state verb from the main chat passes this hook with nothing said, and the state tool refuses it", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    seedAuditFile(project);
    const statePath = seededStateFile(project);
    const before = readFileSync(statePath, "utf-8");
    const env = { ...unownedEnv(), CLAUDE_PROJECT_DIR: project, AIDLC_PROJECT_DIR: project };
    const passes = (command: string) => {
      const r = spawnSync(process.execPath, [HOOK], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } }),
        encoding: "utf-8",
        env,
      });
      expect({ command, status: r.status, said: `${r.stdout}${r.stderr}` })
        .toEqual({ command, status: 0, said: "" });
    };
    for (const verb of ENGINE_OWNED) passes(`bun .claude/tools/aidlc-state.ts ${verb} feasibility`);
    for (const command of [
      "bun .claude/tools/aidlc.ts engine state approve feasibility",
      "/opt/aidlc/bin/aidlc engine state approve feasibility",
      'sh -c "bun .claude/tools/aidlc-state.ts approve feasibility"',
      "echo ran > first-part.txt && bun .claude/tools/aidlc-state.ts approve feasibility",
    ]) {
      passes(command);
    }
    // The same command, run, is refused by the state tool, by its script and
    // through the dispatcher alike.
    for (const argv of [[STATE, "approve", "feasibility"], [DISPATCHER, "engine", "state", "approve", "feasibility"]]) {
      const r = spawnSync(process.execPath, argv, {
        cwd: project,
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env,
      });
      expect(r.status, `${r.stdout}${r.stderr}`).toBe(1);
      expect(`${r.stdout}${r.stderr}`).toContain("Stage status cannot be changed with aidlc-state.ts approve");
      expect(`${r.stdout}${r.stderr}`).toContain("aidlc-orchestrate.ts report");
    }
    expect(readFileSync(statePath, "utf-8")).toBe(before);
  });

  test("the state tool's refusal offers the main chat the switch; this hook refuses a helper at once, without it", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const env = { ...unownedEnv(), CLAUDE_PROJECT_DIR: project };
    const main = spawnSync(process.execPath, [STATE, "gate-start", "feasibility", "--project-dir", project], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env,
    });
    expect(main.status).toBe(1);
    const words = `${main.stdout}${main.stderr}`;
    expect(words).toContain("aidlc-orchestrate.ts report");
    // The agent offers the switch and, when the person says so, runs the setter itself.
    expect(words).toContain("offer to turn the state-transition check off for this piece of work");
    expect(words).toContain(`config-change --guard.state-transition off --message '${MESSAGE_SLOT}'\` yourself${MESSAGE_FILL} (their yes)`);
    expect(words).not.toContain("--person-words");
    expect(words).not.toContain("/aidlc config set");
    const delegated = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command: "bun .claude/tools/aidlc-state.ts gate-start feasibility" },
        agent_type: "aidlc-developer-agent",
      }),
      encoding: "utf-8",
      env,
    });
    expect(delegated.status).toBe(2);
    expect(delegated.stderr).toContain('Delegated agent "aidlc-developer-agent" cannot run aidlc-state.ts gate-start');
    expect(delegated.stderr).toContain("only the main workflow session can change stage status or routing");
    expect(delegated.stderr).not.toContain("guard.state-transition off");
    expect(delegated.stderr).not.toContain("cannot be turned off from chat");
  });

  test("a delegated refusal appends STATE_TRANSITION_BLOCKED with the refused command and the chat", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    seedAuditFile(project);
    const session = "11111111-2222-3333-4444-555555555555";
    const delegated = spawnSync(process.execPath, [HOOK], {
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        session_id: session,
        tool_input: { command: "bun .claude/tools/aidlc-state.ts gate-start feasibility" },
        agent_type: "aidlc-developer-agent",
      }),
      encoding: "utf-8",
      env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project },
    });
    expect(delegated.status).toBe(2);
    const shard = readFileSync(seededAuditShard(project), "utf-8");
    expect(shard).toContain("STATE_TRANSITION_BLOCKED");
    expect(shard).toContain("**Reason**: delegated-lifecycle");
    expect(shard).toContain("**Target**: aidlc-state.ts gate-start");
    expect(shard).toContain(`**Session**: ${session}`);
  });

  test("a delegated refusal resolves no project writes no row and mints no clone id beside the install", () => {
    // The hook finds its project from its own path, so it runs from a copy of the
    // install: another test file running a tool from the shared dist/claude at the
    // same moment may mint a clone id there.
    const install = mkdtempSync(join(tmpdir(), "t242-install-"));
    try {
      cpSync(join(REPO_ROOT, "dist", "claude"), install, { recursive: true });
      const cloneId = join(install, "aidlc", ".aidlc-engine", "clone-id");
      rmSync(cloneId, { force: true });
      const env = unownedEnv();
      delete env.CLAUDE_PROJECT_DIR;
      delete env.AIDLC_PROJECT_DIR;
      const delegated = spawnSync(process.execPath, [join(install, ".claude", "hooks", basename(HOOK))], {
        input: JSON.stringify({
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command: "bun .claude/tools/aidlc-state.ts gate-start feasibility" },
          agent_type: "aidlc-developer-agent",
        }),
        encoding: "utf-8",
        env,
      });
      expect(delegated.status).toBe(2);
      expect(existsSync(cloneId)).toBe(false);
    } finally {
      rmSync(install, { recursive: true, force: true });
    }
  });

  test("the state CLI rejects every unowned lifecycle verb before dispatch", () => {
    const project = createTestProject();
    projects.push(project);
    for (const verb of ENGINE_OWNED) {
      const r = spawnSync(
        process.execPath,
        [STATE, verb, "fixture", "--project-dir", project],
        {
          timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
          encoding: "utf-8",
          env: unownedEnv(),
        },
      );
      expect(r.status, `${verb}: ${r.stdout}${r.stderr}`).toBe(1);
      expect(`${r.stdout}${r.stderr}`).toContain(
        `Stage status cannot be changed with aidlc-state.ts ${verb}`,
      );
    }
  });

  // #1593: a refusal names a step that works when run. The option the person
  // picked, and the id of the message they asked in, are the only slots the
  // agent fills in; every other part of the step is
  // written out, so the agent runs it as printed instead of guessing.
  const refusalText = (r: { stdout: string; stderr: string }): string => {
    const said = `${r.stdout}${r.stderr}`.trim();
    try {
      return String((JSON.parse(said) as { error?: unknown }).error ?? said);
    } catch {
      return said;
    }
  };
  const unfilledSlots = (text: string): string[] =>
    text.replaceAll("<their choice>", "").replaceAll("<their words>", "").replaceAll(MESSAGE_SLOT, "").match(/<[^<>\s][^<>]*>/g) ?? [];
  const OWNING_STEP = /(?:aidlc-orchestrate\.ts|\baidlc(?:\.exe)? engine orchestrate) (?:next|report)\b/;
  // The copied tree's tool, launched as the copy launch spells it (its config
  // and --no-env-file before the path), which is how this tree prints it.
  const COPY_ORCHESTRATE = withCopyLaunchOptions("bun .claude/tools/aidlc-orchestrate.ts");
  // The quote the step puts round a value: single on POSIX, double on Windows,
  // where the shell may be cmd.exe, PowerShell or Git Bash (quoteCommandArgument's "pasted" form).
  const Q = process.platform === "win32" ? '"' : "'";
  // The project selector as the step prints it: bare on POSIX, in the double
  // quotes every Windows shell reads alike (projectDirArgument).
  const AT = (p: string): string => projectDirArgument(p) ?? ` --project-dir ${p}`;
  const SWITCH_OFFER = "offer to turn the state-transition check off";

  test("#1593: the state tool's refusal leaves no part of its step for the agent to fill in, for every lifecycle verb", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const unfilled: Record<string, string[]> = {};
    for (const verb of ENGINE_OWNED) {
      const r = spawnSync(process.execPath, [STATE, verb, "feasibility", "--project-dir", project], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project },
      });
      expect(r.status, `${verb}: ${r.stdout}${r.stderr}`).toBe(1);
      const text = refusalText(r);
      // A step is named, not just left blank: the engine's own next or report.
      expect(text, verb).toMatch(OWNING_STEP);
      const slots = unfilledSlots(text);
      if (slots.length > 0) unfilled[verb] = slots;
    }
    expect(unfilled).toEqual({});
  });

  test("#1593: a decision refused through the state tool names the report the engine records a given answer with, then next", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const said = (verb: string, ...extra: string[]): string => refusalText(
      spawnSync(process.execPath, [STATE, verb, "feasibility", ...extra, "--project-dir", project], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project },
      }),
    );
    for (const [verb, result] of [
      ["approve", `--result approved --user-input ${Q}<their choice>${Q}`],
      ["reject", `--result rejected --user-input ${Q}Request Changes${Q}`],
      ["revise", "--result revised"],
      ["gate-start", "--result awaiting-approval"],
    ] as const) {
      const text = said(verb);
      const report = `\`${COPY_ORCHESTRATE} report --stage feasibility ${result}${AT(project)}\``;
      expect(text, verb).toContain(report);
      // The report comes first, so a person who already answered is not asked again.
      expect(text.indexOf(report), verb).toBeLessThan(text.indexOf(`orchestrate.ts next --project-dir`));
      expect(unfilledSlots(text), verb).toEqual([]);
    }
    // The Unit of the refused call travels with it.
    expect(said("approve", "--unit", "u1")).toContain(`--stage feasibility --unit u1 --result approved --user-input ${Q}<their choice>${Q} --project-dir`);
    // A Request Changes is the engine's own (requestChangesReportCommand): outside a
    // team Unit's gate or a solo walk one Unit at a time it reports the stage alone.
    expect(said("reject", "--unit", "u1")).toContain(
      `report --stage feasibility --result rejected --user-input ${Q}Request Changes${Q}${AT(project)}\``,
    );
    // No such stage: next alone.
    expect(refusalText(
      spawnSync(process.execPath, [STATE, "approve", "not-a-stage", "--project-dir", project], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project },
      }),
    )).not.toContain("orchestrate.ts report --stage");
  });

  test("#1593: an approval that also adds the skipped stage after it keeps the gate's own route, never the plain report", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const statePath = seededStateFile(project);
    writeFileSync(statePath, readFileSync(statePath, "utf-8").replace("- [ ] user-stories — EXECUTE", "- [S] user-stories — SKIP (poc scope)"), "utf-8");
    const said = (verb: string, stage: string): string => refusalText(
      spawnSync(process.execPath, [STATE, verb, stage, "--project-dir", project], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project },
      }),
    );
    // The gate after Requirements Analysis offers "Approve, and add User Stories
    // next": that choice's route is the stage's own, which records the approval itself.
    const withAdd = said("approve", "requirements-analysis");
    expect(withAdd).toContain(`\`${COPY_ORCHESTRATE} next --add user-stories${AT(project)}\``);
    expect(withAdd).toContain("If their reply also added User Stories, run ");
    expect(withAdd).toContain(`--result approved --user-input ${Q}<their choice>${Q}`);
    expect(unfilledSlots(withAdd)).toEqual([]);
    // The add route is a whole branch after the plain path: nothing follows it.
    const addBranch = withAdd.slice(withAdd.indexOf("If their reply also added"));
    expect(withAdd.indexOf("Then run ")).toBeLessThan(withAdd.indexOf("If their reply also added"));
    expect(addBranch).toContain("instead of both and follow its step, which names the report that records their approval. ");
    expect(addBranch).not.toContain("Then run");
    expect(withAdd).not.toContain("  If their reply");
    // A stage with nothing skipped after it offers no such choice.
    expect(said("approve", "domain-design")).not.toContain("--add");
  });

  // On Windows the step's shell may be cmd.exe, PowerShell or Git Bash, and a
  // carried value rides it only in the double quotes all three read alike; the
  // carried values ride a decision file (#4807) when one of them has no such form.
  test.skipIf(process.platform !== "win32")("#1593: on Windows a carried value no shell spelling runs in everywhere sends the carried values to a decision file the step names", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const said = (...args: string[]): string => refusalText(
      spawnSync(process.execPath, [STATE, ...args, "--project-dir", project], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project },
      }),
    );
    const plain = said("reject", "feasibility", "--feedback", "needs the API first", "--message", "7");
    expect(plain).toContain(`--result rejected --user-input "Request Changes" --reason "needs the API first" --message 7`);
    expect(plain).not.toContain("--decision-args-file");
    const decisionFile = (step: string): { file: string; args: unknown } => {
      const file = /--decision-args-file (aidlc\/\.aidlc-engine\/request-text\/decision-feasibility[^ `]*\.json)/.exec(step)?.[1];
      expect(file, step).toBeDefined();
      return { file: file as string, args: (JSON.parse(readFileSync(join(project, file as string), "utf-8")) as { args: unknown }).args };
    };
    const shouted = said("reject", "feasibility", "--feedback", "Fix this now!", "--message", "7");
    const { file, args } = decisionFile(shouted);
    expect(shouted).toContain(`--result rejected --user-input "Request Changes" --decision-args-file ${file} --project-dir`);
    expect(args).toEqual(["--reason", "Fix this now!", "--message", "7"]);
    expect(shouted).not.toContain("<their words>");
    expect(unfilledSlots(shouted)).toEqual([]);
    // Every carried value goes with it, a finding disposition whole.
    const disposed = said("reject", "feasibility", "--reject-finding", "review.md#R-01=costs $5", "--reopen-finding", "review.md#R-02=not fixed", "--message", "7");
    expect(decisionFile(disposed).args).toEqual(["--reject-finding", "review.md#R-01=costs $5", "--reopen-finding", "review.md#R-02=not fixed", "--message", "7"]);
    // A rejection's choice is the report's own Request Changes: a carried one
    // never goes to the file beside it.
    const labelled = said("reject", "feasibility", "--user-input", "Reject it", "--feedback", "Fix this now!");
    expect(decisionFile(labelled).args).toEqual(["--reason", "Fix this now!"]);
    expect(labelled).toContain(`--user-input "Request Changes" --decision-args-file `);
    const approved = said("approve", "feasibility", "--reason", "costs $5");
    expect(approved).toContain(`--result approved --user-input "<their choice>" --decision-args-file ${decisionFile(approved).file}`);
    expect(approved).toContain("in place of <their choice>; their words themselves are already on record");
    // A choice that went to the file is not asked for on the line as well, and a
    // Unit skip's message id, portable itself, still rides its own report.
    const chosen = said("approve", "feasibility", "--user-input", "Yes!");
    expect(decisionFile(chosen).args).toEqual(["--user-input", "Yes!"]);
    expect(chosen).not.toContain("<their choice>");
    const skipped = said("skip", "feasibility", "--unit", "u1", "--message", "7", "--feedback", "Now!");
    expect(skipped).toContain(`--result skipped --reason "${PERSON_ASKED_SKIP_REASON}" --message 7`);
  });

  test("#1593: every stage still skipped after the gate gets its add route, adjacent to it or not", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const statePath = seededStateFile(project);
    // User Stories stays in the plan; Refined Mockups and Domain Design are skipped.
    writeFileSync(statePath, readFileSync(statePath, "utf-8")
      .replace("- [ ] refined-mockups — EXECUTE", "- [S] refined-mockups — SKIP (poc scope)")
      .replace("- [ ] domain-design — EXECUTE", "- [S] domain-design — SKIP (poc scope)"), "utf-8");
    const said = refusalText(
      spawnSync(process.execPath, [STATE, "approve", "requirements-analysis", "--project-dir", project], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project },
      }),
    );
    expect(said).toContain("If their reply also added Refined Mockups, run ");
    expect(said).toContain(`\`${COPY_ORCHESTRATE} next --add refined-mockups${AT(project)}\``);
    expect(said).toContain("If their reply also added Domain Design, run ");
    expect(said).toContain(`\`${COPY_ORCHESTRATE} next --add domain-design${AT(project)}\``);
    expect(said).not.toContain("--add user-stories");
    expect(unfilledSlots(said)).toEqual([]);
  });

  test("#1593: a stage skip refused through the state tool keeps the engine's skip route", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const said = (...rest: string[]): string => refusalText(
      spawnSync(process.execPath, [STATE, "skip", ...rest, "--project-dir", project], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project },
      }),
    );
    const stage = said("feasibility");
    expect(stage).toContain(`\`${COPY_ORCHESTRATE} next --skip feasibility${AT(project)}\``);
    expect(stage.indexOf("next --skip")).toBeLessThan(stage.indexOf(`orchestrate.ts next --project-dir`));
    expect(unfilledSlots(stage)).toEqual([]);
    // One Unit's skip is the engine's report that skips its step as the person
    // asked, with the message they asked in when the call named it; a slug that
    // is no stage names next alone.
    const unit = said("feasibility", "--unit", "u1", "--message", "42");
    expect(unit).not.toContain("--skip");
    expect(unit).toContain(
      `\`${COPY_ORCHESTRATE} report --stage feasibility --unit u1 --result skipped --reason ${Q}the person asked to skip it${Q} --message 42${AT(project)}\``,
    );
    expect(unfilledSlots(unit)).toEqual([]);
    expect(said("not-a-stage")).not.toContain("--skip");
    expect(said("not-a-stage")).not.toContain("--result skipped");
  });

  test("#1593: a refused decision carries the decision arguments the call named, and leaves out what the report does not take", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const said = (verb: string, ...extra: string[]): string => refusalText(
      spawnSync(process.execPath, [STATE, verb, "feasibility", ...extra, "--project-dir", project], {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project },
      }),
    );
    // A finding the person accepted, and the message they decided in, ride the
    // approval; their reply is theirs to fill in, never a label put in their mouth.
    const approved = said("approve", "--accept-finding", "review.md#R-03=we carry it", "--message", "42", "--artifacts", "a.md");
    expect(approved).toContain(
      `report --stage feasibility --result approved --user-input ${Q}<their choice>${Q} --accept-finding ${Q}review.md#R-03=we carry it${Q} --message 42${AT(project)}\``,
    );
    expect(approved).toContain("with the option their reply picked (Approve or Accept as-is) in place of <their choice>");
    expect(approved).not.toContain("--artifacts");
    expect(approved).not.toContain("--user-input Approve");
    // A gate the engine backfills for the person's approval is that approval's
    // report; the state tool's own flags never reach the report.
    const backfilled = said("gate-start", "--recovered", "--person-approves");
    expect(backfilled).toContain(`report --stage feasibility --result approved --user-input ${Q}<their choice>${Q} --project-dir`);
    expect(said("gate-start", "--recovered", "--person-approves", "--user-input", "Accept as-is")).toContain(`--result approved --user-input ${Q}Accept as-is${Q} --project-dir`);
    expect(backfilled).not.toMatch(/--recovered|--person-approves/);
    const reopened = said("gate-start", "--recovered");
    expect(reopened).toContain("report --stage feasibility --result awaiting-approval --project-dir");
    expect(reopened).not.toContain("--recovered");
    // The reply the call carried stands in for the default one.
    // The reply the call carried is the one recorded, as given.
    expect(said("approve", "--user-input", "Accept as-is")).toContain(`--result approved --user-input ${Q}Accept as-is${Q} --project-dir`);
    expect(said("approve", "--user-input", "Accept as-is")).not.toContain("<their choice>");
    // A Request Changes keeps its dispositions and reason; the state tool's --feedback is the report's --reason.
    const rejected = said("reject", "--reject-finding", "review.md#R-01=not a defect", "--feedback", "needs the API first", "--message", "7");
    expect(rejected).toContain(
      `--result rejected --user-input ${Q}Request Changes${Q} --reject-finding ${Q}review.md#R-01=not a defect${Q} --reason ${Q}needs the API first${Q} --message 7${AT(project)}\``,
    );
    for (const text of [approved, rejected]) expect(unfilledSlots(text)).toEqual([]);
  });

  test("#1593: a pause refused through the state tool keeps its own step, so a person's stop is not turned into carrying on", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const r = spawnSync(process.execPath, [STATE, "park", "feasibility", "--project-dir", project], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project },
    });
    expect(r.status).toBe(1);
    const text = refusalText(r);
    expect(text).toContain(`\`${COPY_ORCHESTRATE} park --person-asked${AT(project)}\``);
    expect(text.indexOf("park --person-asked")).toBeLessThan(text.indexOf("orchestrate.ts next"));
    expect(unfilledSlots(text)).toEqual([]);
  });

  test("#1593: the state tool's refusal names the engine's own step ahead of the switch, and that step runs as printed", () => {
    const project = createOrchestrationTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    seedAuditFile(project);
    const env = { ...unownedEnv(), CLAUDE_PROJECT_DIR: project };
    const refused = spawnSync(process.execPath, [STATE, "advance", "feasibility", "--project-dir", project], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env,
    });
    expect(refused.status).toBe(1);
    // advance, a verb whose owning step is next: a decision verb's first step is
    // the report that records the person's given answer, which only runs once
    // they replied (pinned by the decision test above).
    const text = refusalText(refused);
    // The step is a command written out in full: quoted, as every runnable
    // step in a refusal is, and the engine's own (next or report), not the switch.
    const steps = [...text.matchAll(/`([^`]+)`/g)].map((m) => m[1]).filter((c) => OWNING_STEP.test(c));
    expect(steps, text).not.toEqual([]);
    const step = steps[0];
    // The engine's step comes first; the switch stays the person's option after it.
    expect(text.indexOf(step), text).toBeLessThan(
      text.includes(SWITCH_OFFER) ? text.indexOf(SWITCH_OFFER) : Number.POSITIVE_INFINITY,
    );
    expect(unfilledSlots(step)).toEqual([]);
    // Run the step exactly as printed, from the project, against the tree the
    // project has installed: the launcher, the tool path and every argument are
    // the refusal's own. Only the shell is ours, so the step must be one plain
    // command (no wrapper, pipe or second command) that this tree spells.
    expect(step, text).toMatch(/^bun (?:--[^\s]+ )*\.claude\/tools\/aidlc-orchestrate\.ts (?:next|report)(?: [^;&|<>`$]*)?$/);
    // A value in single quotes (POSIX) or the double quotes every Windows shell reads alike.
    const words = step.match(/'[^']*'|"[^"]*"|\S+/g)?.map((w) => w.replace(/^'(.*)'$/, "$1").replace(/^"(.*)"$/, "$1")) ?? [];
    const at = words.indexOf("--project-dir");
    if (at >= 0) expect(resolve(project, words[at + 1] ?? ""), step).toBe(resolve(project));
    cpSync(join(REPO_ROOT, "dist", "claude", ".claude"), join(project, ".claude"), { recursive: true });
    // Bun's own launch options come before the tool path; they are the step's too.
    const toolAt = words.findIndex((w, i) => i > 0 && !w.startsWith("--"));
    const tool = join(project, words[toolAt]);
    expect(existsSync(tool), tool).toBe(true);
    const ran = spawnSync(process.execPath, [...words.slice(1, toolAt), tool, ...words.slice(toolAt + 1)], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      cwd: project,
      encoding: "utf-8",
      env,
    });
    expect(ran.status, `${ran.stdout}${ran.stderr}`).toBe(0);
    // The engine answers with a directive, the way a step it owns does, and
    // one the agent can act on: an error directive also exits 0.
    expect(() => JSON.parse(ran.stdout.trim()), ran.stdout).not.toThrow();
    expect((JSON.parse(ran.stdout.trim()) as { kind?: unknown }).kind, ran.stdout).not.toBe("error");
  });

  test("the state CLI honors a lowered state-transition fence without corrupting JSON stdout", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    seedAuditFile(project);
    const statePath = seededStateFile(project);
    const state = readFileSync(statePath, "utf-8");
    writeFileSync(
      statePath,
      state.replace(
        "## Scope Configuration\n",
        "## Scope Configuration\n- **Guards Off**: state-transition (set by you)\n",
      ),
    );
    const r = spawnSync(
      process.execPath,
      [STATE, "checkbox", "scope-definition=in-progress", "--project-dir", project],
      {
        encoding: "utf-8",
        env: { ...unownedEnv(), AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "0" },
      },
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(JSON.parse(r.stdout).updated).toBe(true);
    expect(r.stderr).toContain(
      "Continuing past the state-transition check because it is off for this piece of work (set by you)",
    );
    expect(readFileSync(statePath, "utf-8")).toContain("- [-] scope-definition");
    const rows = readFileSync(seededAuditShard(project), "utf-8")
      .split("\n## ")
      .filter((row) => row.includes("**Event**: GUARD_STOOD_ASIDE"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("**Guard**: state-transition");
    expect(rows[0]).toContain("**Tool**: aidlc-state.ts");
    expect(rows[0]).toContain("**Details**: aidlc-state.ts checkbox");
  });

  test("under Guard Policy off the state CLI carries a direct transition through without a line", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    seedAuditFile(project);
    const statePath = seededStateFile(project);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8").replace(/^- \*\*Change Control\*\*:.*$/m, "- **Guard Policy**: off (set by you)"),
    );
    const r = spawnSync(
      process.execPath,
      [STATE, "checkbox", "scope-definition=in-progress", "--project-dir", project],
      {
        encoding: "utf-8",
        env: { ...unownedEnv(), AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "0" },
      },
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(JSON.parse(r.stdout).updated).toBe(true);
    // Off means off: the row records the pass and nothing is said.
    expect(r.stderr).not.toContain("Continuing past");
    const rows = readFileSync(seededAuditShard(project), "utf-8")
      .split("\n## ")
      .filter((row) => row.includes("**Event**: GUARD_STOOD_ASIDE"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("**Guard**: state-transition");
  });

  test("a conversation that has not joined the workflow is not stopped by the hook with an offer to turn off a check that is off", () => {
    // The hook kept the check up for a chat outside the workflow and offered to
    // turn it off, though Guard Policy off already had. The state tool's own
    // check reads the same policy, so it decides.
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    seedAuditFile(project);
    const statePath = seededStateFile(project);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8").replace(/^- \*\*Change Control\*\*:.*$/m, "- **Guard Policy**: off (set by you)"),
    );
    // No cursor names the record, so this chat stands outside it.
    const cursor = join(dirname(dirname(statePath)), "active-intent");
    if (existsSync(cursor)) writeFileSync(cursor, "");
    const r = spawnSync(process.execPath, [HOOK], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        session_id: "11111111-2222-4333-8444-555555555555",
        tool_input: { command: "bun .claude/tools/aidlc-state.ts approve feasibility" },
      }),
      encoding: "utf-8",
      env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project, AIDLC_PROJECT_DIR: project },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toContain("offer to turn the state-transition check off");
  });

  test("under Guard Policy off this hook does not read a direct state command: nothing said, no row", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    seedAuditFile(project);
    const statePath = seededStateFile(project);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8").replace(/^- \*\*Change Control\*\*:.*$/m, "- **Guard Policy**: off (set by you)"),
    );
    const r = spawnSync(process.execPath, [HOOK], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        session_id: "11111111-2222-4333-8444-555555555555",
        tool_input: { command: "bun .claude/tools/aidlc-state.ts approve feasibility" },
      }),
      encoding: "utf-8",
      env: { ...unownedEnv(), CLAUDE_PROJECT_DIR: project, AIDLC_PROJECT_DIR: project },
    });
    expect(r.status, r.stderr).toBe(0);
    expect(`${r.stdout}${r.stderr}`).toBe("");
    // The state tool records the pass when the command runs; the hook adds no row of its own.
    expect(readFileSync(seededAuditShard(project), "utf-8")).not.toContain("**Event**: GUARD_STOOD_ASIDE");
  });

  test("under the person's own switch the stand-aside line is said once, by the state tool, with one row", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    seedAuditFile(project);
    const statePath = seededStateFile(project);
    writeFileSync(
      statePath,
      readFileSync(statePath, "utf-8").replace(
        "## Scope Configuration\n",
        "## Scope Configuration\n- **Guards Off**: state-transition (set by you)\n",
      ),
    );
    const env = { ...unownedEnv(), CLAUDE_PROJECT_DIR: project, AIDLC_PROJECT_DIR: project, AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "0" };
    const hook = spawnSync(process.execPath, [HOOK], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: JSON.stringify({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        session_id: "11111111-2222-4333-8444-555555555555",
        tool_input: { command: "bun .claude/tools/aidlc-state.ts checkbox scope-definition=in-progress" },
      }),
      encoding: "utf-8",
      env,
    });
    expect(hook.status, hook.stderr).toBe(0);
    const state = spawnSync(process.execPath, [STATE, "checkbox", "scope-definition=in-progress", "--project-dir", project], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env,
    });
    expect(state.status, `${state.stdout}${state.stderr}`).toBe(0);
    const said = [hook.stdout, hook.stderr, state.stdout, state.stderr].join("\n");
    expect(said.split("Continuing past the state-transition check").length - 1).toBe(1);
    expect(state.stderr).toContain("Continuing past the state-transition check because it is off for this piece of work (set by you)");
    const rows = readFileSync(seededAuditShard(project), "utf-8")
      .split("\n## ")
      .filter((row) => row.includes("**Event**: GUARD_STOOD_ASIDE"));
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("**Tool**: aidlc-state.ts");
  });

  test("the state CLI refuses direct transitions when the state-transition fence is not lowered", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    seedAuditFile(project);
    const statePath = seededStateFile(project);
    const before = readFileSync(statePath, "utf-8");
    const r = spawnSync(
      process.execPath,
      [STATE, "checkbox", "scope-definition=in-progress", "--project-dir", project],
      {
        encoding: "utf-8",
        env: { ...unownedEnv(), AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "0" },
      },
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(1);
    expect(r.stderr).toContain("Stage status cannot be changed");
    expect(readFileSync(statePath, "utf-8")).toBe(before);
    expect(readFileSync(seededAuditShard(project), "utf-8")).not.toContain(
      "**Event**: GUARD_STOOD_ASIDE",
    );
  });

  test("a copied static owner token does not authorize a direct state transition", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const env = unownedEnv();
    env.AIDLC_STATE_TRANSITION_OWNER = "orchestrate";
    const r = spawnSync(
      process.execPath,
      [STATE, "gate-start", "feasibility", "--project-dir", project],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
    );
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toContain(
      "Stage status cannot be changed with aidlc-state.ts gate-start",
    );
  });

  test("report propagates parent-bound ownership with both caller ownership vars cleared", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const env = unownedEnv();
    env.AIDLC_SKIP_ARTIFACT_GUARD = "1";
    env.AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD = "1";
    const r = spawnSync(
      process.execPath,
      [
        ORCHESTRATE,
        "report",
        "--stage",
        "feasibility",
        "--result",
        "awaiting-approval",
        "--project-dir",
        project,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(r.stdout).toContain("Recorded awaiting-approval");
    expect(readFileSync(seededStateFile(project), "utf-8")).toContain(
      "- [?] feasibility",
    );
  });

  test("production reports require a reply from the person, and rejection feedback", () => {
    for (const result of ["approved", "rejected"] as const) {
      const project = createTestProject();
      projects.push(project);
      seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
      const env = unownedEnv();
      env.AIDLC_SKIP_ARTIFACT_GUARD = "1";
      delete env.AIDLC_SKIP_HUMAN_PRESENCE_GUARD;
      const r = spawnSync(
        process.execPath,
        [
          ORCHESTRATE,
          "report",
          "--stage",
          "feasibility",
          "--result",
          result,
          "--project-dir",
          project,
        ],
        { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
      );
      expect(r.status, `${result}: ${r.stdout}${r.stderr}`).toBe(0);
      // Either way it goes back to the agent as its next step.
      expect(r.stdout, result).toContain('"kind":"print"');
      expect(r.stdout, result).toContain(
        result === "approved" ? "names no choice" : "Request Changes requires nonblank revision feedback",
      );
      expect(readFileSync(seededStateFile(project), "utf-8"), result).toContain(
        "- [-] feasibility",
      );
    }
  });

  test("set-status rejects callers other than the statusline hook", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(project, join(FIXTURES_DIR, "state-mid-ideation.md"));
    const env = { ...process.env };
    delete env.AIDLC_STATUSLINE_OWNER;
    const r = spawnSync(
      process.execPath,
      [
        UTILITY,
        "set-status",
        "--stage",
        "scope-definition",
        "--project-dir",
        project,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
    );
    expect(r.status).toBe(1);
    expect(`${r.stdout}${r.stderr}`).toContain(
      "status synchronization is owned by the sync-workflow-state hook",
    );
  });

  test("the state CLI still permits read-only access without an owner marker", () => {
    const project = createTestProject();
    projects.push(project);
    seedStateFile(
      project,
      join(FIXTURES_DIR, "state-mid-ideation.md"),
    );
    const r = spawnSync(
      process.execPath,
      [STATE, "get", "Current Stage", "--project-dir", project],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: unownedEnv(),
      },
    );
    expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
    expect(r.stdout.trim()).toBe("feasibility");
  });

  test("non-initialization stages delegate lifecycle transitions and Learn writes through the conditional module", () => {
    expect(NON_INITIALIZATION_STAGES).toHaveLength(31);
    for (const path of NON_INITIALIZATION_STAGES) {
      const body = readFileSync(path, "utf-8");
      const label = relative(REPO_ROOT, path);
      const slug = basename(path, ".md");

      expect(body, label).toMatch(
        new RegExp(
          String.raw`(?:aidlc-orchestrate\.ts|engine orchestrate) report\s+--stage\s+${slug}\b`,
        ),
      );
      expect(body, label).not.toMatch(DIRECT_LIFECYCLE_VERB);
      expect(body, label).not.toMatch(DIRECT_CHECKBOX_COMPLETION);
      expect(body, label).not.toMatch(DIRECT_STATE_HEADING);
      expect(body, label).not.toMatch(DIRECT_PHASE_BOOKKEEPING);

      // Stage files carry only the conditional module pointer; that module owns
      // routing and the learnings tool owns writes. No retired direct-write
      // target may return to a stage body.
      expect(body, label).toContain("stage-protocol-learnings.md");
      expect(body, label).toMatch(/`directive\.protocol_modules`\s+lists\s+`learnings`/);
      expect(body, label).not.toContain("memory/phases/<phase>.md");
      expect(body, label).not.toContain("memory/<org|team|project>.md");
      expect(body, label).not.toContain(
        "{{HARNESS_DIR}}/rules/aidlc-phase-<phase>.md",
      );
      expect(body, label).not.toContain(
        "{{HARNESS_DIR}}/rules/aidlc-<org|team|project>.md",
      );
      expect(body, label).not.toContain("{{HARNESS_DIR}}/rules/");
    }
  });

  test("conditional skips and opt-in stages use engine-owned commands", () => {
    const stage = (phase: string, slug: string): string =>
      readFileSync(join(STAGES_ROOT, phase, `${slug}.md`), "utf-8");

    expect(stage("inception", "reverse-engineering")).toContain(
      "{{INVOKE}} engine orchestrate report --stage reverse-engineering --result skipped --reason '<reason>'",
    );
    expect(stage("inception", "user-stories")).toContain(
      "{{INVOKE}} engine orchestrate report --stage user-stories --result skipped --reason '<reason>'",
    );
    expect(stage("inception", "requirements-analysis")).toContain(
      "{{INVOKE}} engine orchestrate next --add user-stories",
    );
    expect(stage("inception", "domain-design")).toContain(
      "{{INVOKE}} engine orchestrate next --add units-generation",
    );
  });

  // The runtime-integrity walk must visit each script once per tool call.
  // A re-walk once per path that reaches a script would hang the hook on an
  // ordinary Bash command when many parents reach a shared helper (a diamond,
  // no cycle) or scripts run each other.
  test("runtime integrity walks shared and mutually-running scripts once (no blowup)", () => {
    const project = createTestProject();
    projects.push(project);
    const scripts = join(project, "scripts");
    mkdirSync(scripts, { recursive: true });
    const write = (name: string, body: string) => writeFileSync(join(scripts, name), `#!/bin/bash\n${body}\n`);
    const verdict = (command: string) =>
      violatesRuntimeIntegrity({ cwd: project, tool_name: "Bash", tool_input: { command } });

    // A strict acyclic DAG (every script runs only deeper-layer scripts, no
    // cycle). A re-walk per path is width**layers; a walk per script is
    // layers*width. The 5s bound is generous so it is not flaky on a slow box.
    const layers = 8;
    const width = 4;
    for (let i = 0; i < layers; i++) {
      for (let w = 0; w < width; w++) {
        const next = i + 1 < layers
          ? Array.from({ length: width }, (_, c) => `bash scripts/l${i + 1}_${c}.sh`).join("\n")
          : "echo leaf";
        write(`l${i}_${w}.sh`, next);
      }
    }
    let start = performance.now();
    expect(verdict("bash scripts/l0_0.sh")).toBe(false);
    expect(performance.now() - start).toBeLessThan(5000);

    // Six scripts that each run the other five (mutual cycles): termination
    // here previously leaned on the depth cap.
    const ring = ["a", "b", "c", "d", "e", "f"];
    for (const self of ring) {
      write(`${self}.sh`, ring.filter((o) => o !== self).map((o) => `bash scripts/${o}.sh`).join("\n"));
    }
    start = performance.now();
    expect(verdict("bash scripts/a.sh")).toBe(false);
    expect(performance.now() - start).toBeLessThan(5000);

    // Caching a clean walk must not hide a protected target reached through a
    // shared child: two parents both run a leaf that writes a runtime record.
    write("leaf.sh", "rm -rf aidlc/.aidlc-sessions");
    write("p1.sh", "bash scripts/leaf.sh");
    write("p2.sh", "bash scripts/leaf.sh");
    write("diamond.sh", "bash scripts/p1.sh\nbash scripts/p2.sh");
    expect(verdict("bash scripts/diamond.sh")).toBe(true);
  });

  // A clean walk cut short by MAX_EXECUTION_DEPTH is not a clean script: when a
  // long chain reaches x.sh too deep to see y.sh's write, the same tool call
  // running x.sh directly must still be refused. The sweep runs past the limit
  // so the test does not depend on how many depth steps one hop costs.
  test("runtime integrity walks a script again when it reaches it shallower", () => {
    const project = createTestProject();
    projects.push(project);
    const scripts = join(project, "scripts");
    mkdirSync(scripts, { recursive: true });
    const write = (name: string, body: string) => writeFileSync(join(scripts, name), `#!/bin/bash\n${body}\n`);
    const verdict = (command: string) =>
      violatesRuntimeIntegrity({ cwd: project, tool_name: "Bash", tool_input: { command } });

    write("x.sh", "bash scripts/y.sh");
    write("y.sh", "rm -rf aidlc/.aidlc-sessions");
    expect(verdict("bash scripts/x.sh")).toBe(true);
    let cut = 0;
    for (let length = 1; length <= 24; length++) {
      for (let hop = 1; hop <= length; hop++) {
        write(`c${length}_${hop}.sh`, hop < length ? `bash scripts/c${length}_${hop + 1}.sh` : "bash scripts/x.sh");
      }
      const chain = `bash scripts/c${length}_1.sh`;
      if (!verdict(chain)) cut++;
      expect(verdict(`${chain}; bash scripts/x.sh`), `chain of ${length}`).toBe(true);
    }
    // The sweep reached the limit: the longest chains alone come back clean.
    expect(cut).toBeGreaterThan(0);
  });
});
