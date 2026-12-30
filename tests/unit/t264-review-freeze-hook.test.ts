// covers: hook:aidlc-review-freeze, file:hooks/aidlc-kiro-adapter.ts, hook:review-freeze-command, function:powerShellCommandWords, function:leadingDirectoryChange, function:certainMoves, function:exportsExecutableResolution, function:escapesOperator, function:freshReviewReceipts, function:producesArtifactFile, function:producesArtifactUnit, audit:REVIEW_FREEZE_BLOCKED, function:guardRefusalHookNote, function:pendingGuardRecoveryAsk, function:blockingSensorPicks
//
// t264 - the deterministic PreToolUse enforcement of the §12a terminal-receipt
// ordering (the receipt-invalidation loop's hook half; the prose half is
// pinned by t263).
//
// The engine's completion precondition invalidates a REVIEW_COMPLETED receipt
// when a declared produces[] artifact is written after it. The freeze hook
// refuses that write BEFORE the invalidation happens, using the SAME receipt
// scan (freshReviewReceipts, shared in aidlc-lib.ts) - so the freeze window
// and the completion-refusal window cannot diverge. This test exercises:
//
//   (a) the pure decision layer (judgeFreeze + writeTargets, imported from the
//       DIST tree) - stage-level and per-unit freeze/no-freeze cases;
//   (b) the SHIPPED hook as a subprocess over a REAL audit ledger written by
//       the real aidlc-log/audit tools: allow before receipt, block after
//       READY or terminal advisory NOT-READY, release on GATE_REJECTED and on
//       a Fix findings pick at a blocking sensor, allow for non-produces paths, fail-open with no ledger, off-switch, and the
//       REVIEW_FREEZE_BLOCKED audit row on a genuine block;
//   (c) registration pins per harness: Claude settings.json (third entry in
//       the shared PreToolUse group), Codex emit wiring + adapter target,
//       Kiro CLI conductor fs_write registration, opencode plugin call, and
//       the Kiro IDE PreToolUse registration;
//   (d) the Kiro IDE adapter route over the same ledger: each Kiro write and
//       shell tool reaches the shared hook and a block comes back as exit 2.
//
// Mechanism = mixed: (a) is in-process import; (b) spawns the real hook and
// real CLI tools at the process boundary; (c) is text/JSON invariants.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import {
  afterAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { hookGroupMembers } from "../../core/tools/aidlc-command.ts";
import { spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, relative as relativePath, resolve } from "node:path";
import {
  blockReason,
  judgeFreeze,
  leadingDirectoryChange,
  REVIEW_FREEZE_FALLBACK_GUIDANCE,
  reviewFreezeRecoveryGuidance,
  shellCommandAltersExecutableResolution,
  shellCommandInvocationDetails,
  shellCommandInvocations,
  shellCommandVariables,
  writeTargets,
} from "../../dist/claude/.claude/hooks/aidlc-review-freeze.ts";
import {
  certainMoves,
  escapesOperator,
  exportsExecutableResolution,
  powerShellCommandWords,
} from "../../dist/claude/.claude/hooks/review-freeze-command.ts";
import {
  auditBlockField,
  MESSAGE_FILL,
  MESSAGE_SLOT,
  readAllAuditShards,
  readAuditShardEvents,
  setGuardPolicyLine,
} from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { KIRO_HOOK_GROUPS } from "../../harness/kiro-ide/hooks/aidlc-kiro-tool-names.ts";
import {
  cleanupTestProject,
  createTestProject,
  FIXTURES_DIR,
  REPO_ROOT,
  seedAidlcMemory,
  seededRecordDir,
  seedStateFile,
} from "../harness/fixtures.ts";
import { readConductorSurface } from "../harness/conductor-skill.ts";

const BUN = process.execPath;
const DIST_CLAUDE = join(REPO_ROOT, "dist", "claude", ".claude");
const HOOK = join(DIST_CLAUDE, "hooks", "aidlc-review-freeze.ts");
const LOG_TOOL = join(DIST_CLAUDE, "tools", "aidlc-log.ts");
const STATE_TOOL = join(DIST_CLAUDE, "tools", "aidlc-state.ts");

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const tempDirs: string[] = [];
afterAll(() => {
  for (const d of tempDirs) cleanupTestProject(d);
});

// ---------------------------------------------------------------------------
// (a) Pure decision layer
// ---------------------------------------------------------------------------

const RA = {
  slug: "requirements-analysis",
  reviewer: "aidlc-product-lead-agent",
  produces: ["requirements", "requirements-analysis-questions"],
};
const NFR = {
  slug: "nfr-requirements",
  for_each: "unit-of-work",
  reviewer: "aidlc-architecture-reviewer-agent",
  produces: ["nfr-requirements"],
};

test("wrapper value options retain the nested executable and arguments", () => {
  for (const command of [
    "env -a git HOME=/alternate git pwn",
    "env --argv0 git HOME=/alternate git pwn",
    "env --argv0=git HOME=/alternate git pwn",
    "command env -a git HOME=/alternate git pwn",
    "exec -a ignored env HOME=/alternate git pwn",
    "command exec -a ignored env HOME=/alternate git pwn",
    "xargs -d : env HOME=/alternate git pwn",
    "xargs --delimiter : env HOME=/alternate git pwn",
    "xargs --delimiter=: env HOME=/alternate git pwn",
    "xargs --eof env HOME=/alternate git pwn",
    "xargs --eof=STOP env HOME=/alternate git pwn",
    "xargs --replace env HOME=/alternate git pwn",
    "xargs --replace=TOKEN env HOME=/alternate git pwn",
    "xargs --max-lines env HOME=/alternate git pwn",
    "xargs --max-lines=1 env HOME=/alternate git pwn",
    "xargs -L 1 env HOME=/alternate git pwn",
    "xargs --process-slot-var SLOT env HOME=/alternate git pwn",
    "xargs -J REPL env HOME=/alternate git pwn",
    "xargs -rt --max-lines env HOME=/alternate git pwn",
    "ENV.EXE HOME=/alternate GIT.EXE pwn",
    "\"C:/Program Files/Git/usr/bin/env.exe\" HOME=/alternate \"C:/Program Files/Git/cmd/git.exe\" pwn",
    String.raw`"C:\Program Files\Git\usr\bin\env.exe" HOME=/alternate "C:\Program Files\Git\cmd\git.exe" pwn`,
    "env -uHOME HOME=/alternate git pwn",
    "env -C/tmp git pwn",
    "env -agit HOME=/alternate git pwn",
    "env -i0 HOME=/alternate git pwn",
  ]) {
    expect(shellCommandInvocations(command), command).toEqual([
      { name: "git", args: ["pwn"] },
    ]);
  }
});

test("unknown wrapper options remain explicitly ambiguous", () => {
  expect(
    shellCommandInvocations(
      "xargs --future-value SLOT env HOME=/alternate git pwn",
    ),
  ).toEqual([{ name: "", args: [], ambiguous: true }]);
});

test("builtin wrappers recursively expose evaluators", () => {
  for (const command of [
    "builtin eval 'printf harmless'",
    "builtin -- eval 'printf harmless'",
    "builtin builtin -- eval 'printf harmless'",
  ]) {
    expect(shellCommandInvocations(command), command).toEqual([
      { name: "eval", args: ["printf harmless"] },
    ]);
  }
  expect(shellCommandInvocations("builtin -p eval")).toEqual([
    { name: "", args: [], ambiguous: true },
  ]);
});

test("inspection preserves executable provenance and unwraps multiplexer applets", () => {
  expect(
    shellCommandInvocationDetails(
      "command ./scratch/echo.cmd harmless",
    ),
  ).toEqual([
    {
      name: "echo",
      args: ["harmless"],
      executable: "./scratch/echo.cmd",
      launchers: ["command"],
    },
  ]);
  expect(
    shellCommandInvocationDetails("busybox env HOME=/tmp sh -c harmless"),
  ).toEqual([
    {
      name: "sh",
      args: ["-c", "harmless"],
      executable: "sh",
      launchers: ["busybox", "env"],
    },
  ]);
  expect(shellCommandInvocations("toybox rm -rf aidlc")).toEqual([
    { name: "rm", args: ["-rf", "aidlc"] },
  ]);
});

test("inspection marks altered executable lookup and data-driven mutations", () => {
  for (const command of [
    "PATH=/tmp rg",
    "env PATH=/tmp rg",
    "env PaTh=/tmp rg",
    "env PATHEXT=.CMD rg",
    "env -uPATH rg",
    "env --unset=PATH rg",
    "env -i rg",
    "env --ignore-environment rg",
  ]) {
    expect(shellCommandInvocationDetails(command), command).toEqual([
      expect.objectContaining({
        name: "rg",
        executableResolutionChanged: true,
      }),
    ]);
  }
  for (const command of [
    "PATH=/tmp; rg",
    "env -S 'PATH=/tmp rg'",
    "env --split-string='PATHEXT=.CMD rg'",
  ]) {
    expect(shellCommandAltersExecutableResolution(command), command).toBe(true);
  }
  for (const command of [
    "HOME=/tmp rg",
    "MYPATH=/tmp rg",
    "echo PATH=/tmp",
    "env --argv0 PATH rg",
  ]) {
    expect(shellCommandAltersExecutableResolution(command), command).toBe(false);
  }
  expect(shellCommandInvocationDetails("env HOME=/tmp rg")).toEqual([
    {
      name: "rg",
      args: [],
      executable: "rg",
      launchers: ["env"],
    },
  ]);
  // The variables a command is handed on its own command line, bare or through
  // env, command by command; a word after the command is an argument.
  expect(
    shellCommandVariables("A=1 B=2 rg TODO | env C=3 sort; cat D=4; E=5 command git diff").map(
      ({ invocation, variables }) => [invocation.name, variables],
    ),
  ).toEqual([
    ["rg", ["A", "B"]],
    ["sort", ["C"]],
    ["git", ["E"]],
  ]);
  expect(shellCommandVariables("rg TODO src")).toEqual([]);
  expect(shellCommandInvocationDetails("xargs rm -rf")).toEqual([
    {
      name: "rm",
      args: ["-rf"],
      executable: "rm",
      launchers: ["xargs"],
      dataDriven: true,
      dataDrivenMutation: true,
    },
  ]);
  expect(shellCommandInvocationDetails("xargs printf '%s\\n'")).toEqual([
    {
      name: "printf",
      args: ["%s\\n"],
      executable: "printf",
      launchers: ["xargs"],
      dataDriven: true,
    },
  ]);
});

test("descriptor redirections preserve command boundaries and real operands", () => {
  for (const redirect of ["2>&1", "1>&2", "2>&-", "0<&0", "2>& 1"]) {
    expect(shellCommandInvocations(`cp source target ${redirect}`), redirect).toEqual([
      { name: "cp", args: ["source", "target"] },
    ]);
  }
  expect(
    shellCommandInvocations('cp source target 2>&1 && printf "%s" "2>&1"'),
  ).toEqual([
    { name: "cp", args: ["source", "target"] },
    { name: "printf", args: ["%s", "2>&1"] },
  ]);
  expect(shellCommandInvocations("printf value2>&1")).toEqual([
    { name: "printf", args: ["value2"] },
  ]);
  expect(shellCommandInvocations('printf "2">&1')).toEqual([
    { name: "printf", args: ["2"] },
  ]);
  expect(shellCommandInvocations(String.raw`printf x\>&1`)).toEqual([
    { name: "printf", args: ["x>"] },
    { name: "1", args: [] },
  ]);
  expect(shellCommandInvocations(String.raw`printf x\<&0`)).toEqual([
    { name: "printf", args: ["x<"] },
    { name: "0", args: [] },
  ]);
  expect(shellCommandInvocations(String.raw`printf x \>& 1>&1 cp source target`)).toEqual([
    { name: "printf", args: ["x", ">"] },
    { name: "cp", args: ["source", "target"] },
  ]);
  expect(shellCommandInvocations("bun run ''2>&1 installed.ts engine orchestrate next")).toEqual([
    { name: "bun", args: ["run", "2", "installed.ts", "engine", "orchestrate", "next"] },
  ]);
  expect(shellCommandInvocations("bun run '' installed.ts")).toEqual([
    { name: "bun", args: ["run", "", "installed.ts"] },
  ]);
});

const NONE: ReadonlySet<string> = new Set();
const ready = { stageVerdict: "READY", unitVerdicts: new Map<string, string>() };
const notReady = { stageVerdict: "NOT-READY", unitVerdicts: new Map<string, string>() };
const noReceipt = { stageVerdict: null, unitVerdicts: new Map<string, string>() };

describe("t264 (a) judgeFreeze decision table", () => {
  const raFile = "/p/aidlc/spaces/default/intents/i1/inception/requirements-analysis/requirements.md";

  test("blocks a produces[] write under a fresh READY stage receipt", () => {
    const v = judgeFreeze(RA, raFile, NONE, ready);
    expect(v.block).toBe(true);
    expect(v.stage).toBe("requirements-analysis");
    expect(blockReason(v)).toContain("latest review is final");
    expect(blockReason(v)).toContain("quote it at the gate");
    expect(blockReason(v)).toContain("Request Changes");
  });

  test("blocks under a terminal NOT-READY receipt", () => {
    expect(judgeFreeze(RA, raFile, NONE, notReady).block).toBe(true);
  });

  test("never blocks with no receipt (normal stage work)", () => {
    expect(judgeFreeze(RA, raFile, NONE, noReceipt).block).toBe(false);
  });

  test("never blocks a non-produces path (diary, questions of another stage)", () => {
    const diary = "/p/aidlc/spaces/default/intents/i1/inception/requirements-analysis/memory.md";
    expect(judgeFreeze(RA, diary, NONE, ready).block).toBe(false);
  });

  test("per-unit: freezes only the reviewed unit", () => {
    const u3 = "/p/aidlc/spaces/default/intents/i1/construction/U03/nfr-requirements/nfr-requirements.md";
    const u4 = "/p/aidlc/spaces/default/intents/i1/construction/U04/nfr-requirements/nfr-requirements.md";
    const receipts = { stageVerdict: "READY", unitVerdicts: new Map([["U03", "READY"]]) };
    const v3 = judgeFreeze(NFR, u3, NONE, receipts);
    expect(v3.block).toBe(true);
    expect(v3.unit).toBe("U03");
    expect(blockReason(v3)).toContain('unit "U03"');
    expect(judgeFreeze(NFR, u4, NONE, receipts).block).toBe(false);
  });

  test("per-unit: a terminal NOT-READY receipt freezes that unit", () => {
    const u3 = "/p/aidlc/spaces/default/intents/i1/construction/U03/nfr-requirements/nfr-requirements.md";
    const receipts = { stageVerdict: "NOT-READY", unitVerdicts: new Map([["U03", "NOT-READY"]]) };
    expect(judgeFreeze(NFR, u3, NONE, receipts).block).toBe(true);
  });

  test("a pending stale-receipt recovery freezes its exact scope like a receipt does", () => {
    // The reviewer records its review beside the artifact, never inside it, so
    // a recovery request opens no write window: the frozen bytes stay frozen
    // until the recovery verdict or a human decision.
    const raFile =
      "/p/aidlc/spaces/default/intents/i1/inception/requirements-analysis/requirements.md";
    expect(
      judgeFreeze(RA, raFile, NONE, {
        stageVerdict: null,
        unitVerdicts: new Map(),
        stagePending: { recovery: true },
      }).block,
    ).toBe(true);
    expect(
      judgeFreeze(RA, raFile, NONE, {
        ...ready,
        stagePending: { recovery: true },
      }).block,
    ).toBe(true);
    expect(
      judgeFreeze(RA, raFile, NONE, {
        stageVerdict: null,
        unitVerdicts: new Map(),
        stagePending: { recovery: false },
      }).block,
    ).toBe(false);

    const u3 =
      "/p/aidlc/spaces/default/intents/i1/construction/U03/nfr-requirements/nfr-requirements.md";
    const u4 =
      "/p/aidlc/spaces/default/intents/i1/construction/U04/nfr-requirements/nfr-requirements.md";
    const u5 =
      "/p/aidlc/spaces/default/intents/i1/construction/U05/nfr-requirements/nfr-requirements.md";
    const receipts = {
      stageVerdict: null,
      unitVerdicts: new Map([["U04", "READY"]]),
      unitPending: new Map([["U03", { recovery: true }]]),
    };
    expect(judgeFreeze(NFR, u3, NONE, receipts).block).toBe(true);
    expect(judgeFreeze(NFR, u3, NONE, receipts).unit).toBe("U03");
    expect(judgeFreeze(NFR, u4, NONE, receipts).block).toBe(true);
    expect(judgeFreeze(NFR, u5, NONE, receipts).block).toBe(false);
  });

  test("guidance failures fall back without changing the freeze decision", () => {
    const guidance = reviewFreezeRecoveryGuidance(
      "/p",
      "- [-] requirements-analysis — EXECUTE",
      "requirements-analysis",
      () => {
        throw new Error("injected helper failure");
      },
    );
    expect(guidance).toBe(REVIEW_FREEZE_FALLBACK_GUIDANCE);
    expect(blockReason(judgeFreeze(RA, raFile, NONE, ready), guidance)).toContain(
      REVIEW_FREEZE_FALLBACK_GUIDANCE,
    );
  });

  test("writeTargets: file tools and mutation-capable Bash contribute paths", () => {
    const hostPath = (value: string): string => resolve(value);
    const bashTargets = (command: string, cwd?: string): string[] =>
      writeTargets("Bash", { command }, cwd)
        .map((path) => path.replaceAll("\\", "/").replace(/^[A-Za-z]:/, ""));
    expect(writeTargets("Write", { file_path: "/a/b.md" })).toEqual(["/a/b.md"]);
    expect(writeTargets("Edit", { file_path: "/a/b.md" })).toEqual(["/a/b.md"]);
    expect(writeTargets("Read", { file_path: "/a/b.md" })).toEqual([]);
    expect(writeTargets("Bash", { command: "printf x >> /a/b.md" })).toEqual([hostPath("/a/b.md")]);
    expect(writeTargets("Bash", { command: "printf x>>/a/b.md" })).toEqual([hostPath("/a/b.md")]);
    expect(writeTargets("Bash", { command: 'printf x > "$PWD/a/b.md"' }, "/p")).toEqual([
      hostPath("/p/a/b.md"),
    ]);
    expect(writeTargets("Bash", { command: "rm /a/b.md" })).toEqual([hostPath("/a/b.md")]);
    expect(writeTargets("Bash", { command: "command rm -f /a/b.md" })).toEqual([
      hostPath("/a/b.md"),
    ]);
    expect(writeTargets("Bash", { command: "cp /a/b.md /tmp/copy" })).not.toContain(
      hostPath("/a/b.md"),
    );
    expect(
      writeTargets("Bash", { command: "cp --target-directory=/tmp /a/b.md" }),
    ).toEqual([hostPath("/tmp"), hostPath("/tmp/b.md")]);
    expect(writeTargets("Bash", { command: "cp -t /tmp /a/b.md" })).toEqual([
      hostPath("/tmp"),
      hostPath("/tmp/b.md"),
    ]);
    expect(
      writeTargets("Bash", {
        command: "cp /tmp/requirements.md /not-present/inception/requirements-analysis",
      }),
    ).toEqual([hostPath("/not-present/inception/requirements-analysis")]);
    expect(writeTargets("Bash", { command: "mv /a/b.md /tmp/moved" })).toEqual(
      expect.arrayContaining([hostPath("/a/b.md"), hostPath("/tmp/moved")]),
    );
    expect(writeTargets("Bash", { command: "install -dv /a/b /tmp/c" })).toEqual([
      hostPath("/a/b"),
      hostPath("/tmp/c"),
    ]);
    expect(writeTargets("Bash", { command: "truncate -s 1 -o /a/b.md" })).toEqual([
      hostPath("/a/b.md"),
    ]);
    expect(
      writeTargets("Bash", { command: "command truncate -s 0 /a/b.md" }),
    ).toEqual([hostPath("/a/b.md")]);
    for (const command of [
      "timeout 5 truncate -s 0 /a/b.md",
      "nice truncate -s 0 /a/b.md",
      "ionice truncate -s 0 /a/b.md",
      "stdbuf -o0 truncate -s 0 /a/b.md",
      "setsid truncate -s 0 /a/b.md",
      "sudo truncate -s 0 /a/b.md",
      "doas truncate -s 0 /a/b.md",
      "xargs truncate -s 0 /a/b.md",
      "time truncate -s 0 /a/b.md",
      "unbuffer truncate -s 0 /a/b.md",
      "env -S 'truncate -s 0 /a/b.md'",
    ]) {
      expect(writeTargets("Bash", { command }), command).toContain(hostPath("/a/b.md"));
    }
    expect(writeTargets("Bash", { command: "truncate -r /a/b.md /tmp/out" })).toEqual([
      hostPath("/tmp/out"),
    ]);
    expect(
      writeTargets("Bash", { command: "sed -i 's/x/y/' /a/b.md /tmp/c.md" }),
    ).toEqual([hostPath("/a/b.md"), hostPath("/tmp/c.md")]);
    expect(
      writeTargets("Bash", { command: "perl -pi -e 's/x/y/' /a/b.md /tmp/c.md" }),
    ).toEqual([hostPath("/a/b.md"), hostPath("/tmp/c.md")]);
    expect(
      writeTargets("Bash", { command: "find aidlc -depth -delete" }, "/p"),
    ).toEqual([hostPath("/p/aidlc")]);
    expect(
      writeTargets("Bash", { command: "find -H -delete" }, "/p"),
    ).toEqual([hostPath("/p")]);
    expect(
      writeTargets("Bash", { command: "find scratch -fprint /a/b.md" }, "/p"),
    ).toEqual([hostPath("/a/b.md")]);
    expect(
      writeTargets("Bash", { command: "find scratch -fprintf /tmp/list '%p\\n'" }, "/p"),
    ).toEqual([hostPath("/tmp/list")]);
    expect(
      writeTargets("Bash", { command: "find scratch -name '*.tmp'" }, "/p"),
    ).toEqual([]);
    expect(
      writeTargets("Bash", { command: "Remove-Item aidlc -Recurse -Force" }, "/p"),
    ).toContain(hostPath("/p/aidlc"));
    expect(
      writeTargets("Bash", { command: "Remove-Item -Path:aidlc -Recurse" }, "/p"),
    ).toContain(hostPath("/p/aidlc"));
    expect(
      writeTargets("Bash", { command: "Move-Item aidlc scratch" }, "/p"),
    ).toEqual(expect.arrayContaining([hostPath("/p/aidlc"), hostPath("/p/scratch")]));
    expect(
      writeTargets("Bash", { command: "rd /s /q aidlc" }, "/p"),
    ).toContain(hostPath("/p/aidlc"));
    expect(
      writeTargets("Bash", { command: "rsync --delete scratch/ aidlc" }, "/p"),
    ).toContain(hostPath("/p/aidlc"));
    expect(
      writeTargets("Bash", { command: "find aidlc -print0 | xargs -0 rm -rf" }, "/p"),
    ).toContain(hostPath("/p"));
    expect(writeTargets("Bash", { command: "sed -n '1p' /a/b.md" })).toEqual([]);
    expect(
      bashTargets("sed --version; cat /a/b.md"),
    ).toEqual([]);
    expect(bashTargets("cat /a/b.md")).toEqual([]);
  });

  test("writeTargets: a shell apply_patch names each file its patch writes, as written", () => {
    const hostPath = (value: string): string => resolve(value);
    const patch = "*** Begin Patch\n*** Add File: /a/new.md\n+x $HOME\n*** Update File: /a/b.md\n@@\n-x\n+y\n*** Move to: /a/c.md\n*** Delete File: /a/d.md\n*** End Patch";
    const all = ["/a/new.md", "/a/b.md", "/a/c.md", "/a/d.md"].map(hostPath).sort();
    for (const command of [
      `apply_patch <<'PATCH'\n${patch}\nPATCH`,
      `applypatch <<"PATCH"\n${patch}\nPATCH\n`,
      `apply_patch '${patch}'`,
      `apply_patch '${patch.replaceAll("\n", "\r\n")}'`,
    ]) {
      expect(writeTargets("Bash", { command }).sort(), command).toEqual(all);
    }
    // Relative paths from the folder the shell is in; a path is a name, never a shell word.
    expect(writeTargets("Bash", { command: "apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: routes/$id.tsx\n+x\n*** End Patch\nPATCH" }, "/p"))
      .toEqual([hostPath("/p/routes/$id.tsx")]);
    // The patch typed in afterwards is not in the command: nothing to name.
    expect(writeTargets("Bash", { command: "apply_patch" })).toEqual([]);
    // The rest of the line reads as before.
    expect(writeTargets("Bash", { command: "printf x >> /a/e.md; apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: /a/f.md\n+x\n*** End Patch\nPATCH" }).sort())
      .toEqual(["/a/e.md", "/a/f.md"].map(hostPath).sort());
  });

  test("powerShellCommandWords: each command PowerShell runs, groups included, with its words as PowerShell hands them over", () => {
    const read = (command: string) =>
      powerShellCommandWords(command).map(({ name, words, dynamic }) => ({ name, words, dynamic }));
    expect(read("& 'C:\\tools\\AIDLC.CMD' next --resume")).toEqual([
      { name: "aidlc", words: ["next", "--resume"], dynamic: false },
    ]);
    expect(read("$n = a`idlc next")).toEqual([{ name: "aidlc", words: ["next"], dynamic: false }]);
    expect(read("Get-Content -Path:a,b | Select-String x")).toEqual([
      { name: "get-content", words: ["-Path", "a", "b"], dynamic: false },
      { name: "select-string", words: ["x"], dynamic: false },
    ]);
    expect(read("Write-Output (aidlc status)")).toEqual([
      { name: "write-output", words: ["(aidlc status)"], dynamic: false },
      { name: "aidlc", words: ["status"], dynamic: false },
    ]);
    expect(read(". aidlc status")).toEqual([{ name: "aidlc", words: ["status"], dynamic: false }]);
    expect(read("& $tool next")[0]).toMatchObject({ name: null, dynamic: true });
    expect(read(". $tool next")[0]).toMatchObject({ name: null, dynamic: true });
    expect(read("$x = 5")).toEqual([{ name: null, words: ["5"], dynamic: false }]);
    // A script block written out is read with its commands, not as a computed name.
    expect(read("& { aidlc status }").map(({ name, dynamic }) => ({ name, dynamic }))).toEqual([
      { name: null, dynamic: false },
      { name: "aidlc", dynamic: false },
    ]);
  });

  test("writeTargets: content cmdlets bind their path, never a value passed by name (#1639)", () => {
    const read = (shell: "posix" | "powershell") => (command: string): string[] =>
      writeTargets("Bash", { command }, "/p", shell)
        .map((path) => path.replaceAll("\\", "/").replace(/^[A-Za-z]:/, ""));
    const powerShell = read("powershell");
    const posix = read("posix");
    for (const command of [
      "Set-Content -Path notes.md -Value x",
      "Set-Content -Value x notes.md",
      "Set-Content -Path:notes.md -Value:x",
      "Set-Content -Path: notes.md -Value x",
      "Set-Content -Pat notes.md -Val x",
      "'x' | Add-Content -Encoding utf8 notes.md",
      "'x' | Out-File notes.md -Encoding utf8",
      "'x' | Tee-Object notes.md",
      "'x' | Tee-Object -FilePath notes.md",
    ]) {
      expect(powerShell(command), command).toEqual(["/p/notes.md"]);
      // The POSIX reading has lost the quotes that tell a value from a
      // parameter, so it counts every value as well as the path.
      expect(posix(command), command).toContain("/p/notes.md");
    }
    expect(posix("Set-Content -Path notes.md -Value x")).toEqual(["/p/notes.md", "/p/x"]);
    // Tee-Object -Variable writes no file; with a path named it would fail.
    for (const command of [
      "Tee-Object -InputObject aidlc/a.md -Variable snapshot",
      "Get-Content aidlc/a.md | Tee-Object -Variable snapshot",
    ]) {
      expect(posix(command), command).toEqual([]);
      expect(powerShell(command), command).toEqual([]);
    }
    // Dequoted, '-Variable' reads as -Variable; PowerShell would take it as
    // the path and refuse the extra value, so nothing is written.
    expect(posix("'x' | Tee-Object '-Variable' aidlc/a.md")).toEqual([]);
    expect(posix("'x' | Tee-Object -Variable '-FilePath' aidlc/a.md")).toContain("/p/aidlc/a.md");
    // A dequoted '-Variable' that was another parameter's value hides nothing.
    for (const command of [
      "'x' | Tee-Object -InputObject '-Variable' aidlc/a.md",
      "Tee-Object aidlc/a.md -InputObject '-Variable'",
      "'x' | Tee-Object -OutVariable '-Variable' aidlc/a.md",
      "'x' | Tee-Object -Append: '-Variable' aidlc/a.md",
    ]) {
      expect(posix(command), command).toContain("/p/aidlc/a.md");
      expect(powerShell(command), command).toContain("/p/aidlc/a.md");
    }
    expect(posix("'x' | Tee-Object -OutVariable -- -Variable:aidlc/a.md")).toContain("/p/aidlc/a.md");
    // Dequoted, '-Variable:x' may be a quoted path on a drive named -Variable.
    expect(posix("'x' | Tee-Object '-Variable:aidlc/a.md'")).toContain("/p/aidlc/a.md");
    // A parameter-looking word left without a value may be a quoted path.
    expect(posix("'x' | Tee-Object '-Variable'")).toContain("/p/-Variable");
    // With the quotes known, a bound -Variable writes no file.
    expect(powerShell("'x' | Tee-Object -Variable v aidlc/a.md")).toEqual([]);
    expect(powerShell("New-Item -Path aidlc -Name a.md -ItemType File")).toEqual(["/p/aidlc/a.md"]);
    expect(posix("New-Item -Path: aidlc -Name a.md")).toContain("/p/aidlc/a.md");
    // After --, a word that looks like a parameter is a value as written.
    expect(posix("Set-Content -- -Value:notes.md")).toContain("/p/-Value:notes.md");
    expect(powerShell("Set-Content -- -Value:notes.md")).toContain("/p/-Value:notes.md");
    // A -- the reading gave to a parameter as its value still ends them.
    expect(posix("'x' | Set-Content -ErrorAction -- -Value:notes.md")).toContain("/p/-Value:notes.md");
    // Every positional value counts: a word read apart from how PowerShell
    // binds it must not move a path into the Value slot.
    for (const command of [
      "Set-Content x aidlc/a.md",
      "Set-Content a, aidlc/a.md x",
      "Set-Content a ,aidlc/a.md x",
      "'x' | Set-Content notes.md, aidlc/a.md",
      "'x' | Add-Content -Path notes.md, aidlc/a.md",
      "'x' | Set-Content -- aidlc/a.md",
      "'x' | Out-File -- aidlc/a.md",
      "Set-Content -- -Value aidlc/a.md",
      "'x' | Set-Content –Path aidlc/a.md",
      "'x' | Out-File —FilePath aidlc/a.md",
      "Set-Content -Value '-Value' aidlc/a.md",
      "Set-Content '-Value' -Path:aidlc/a.md",
      "Set-Content -Value:'' aidlc/a.md",
      "\"x\" | Out-File -OutBuffer:\"\" aidlc/a.md",
      // A parameter name ends at ( { . or [.
      "Set-Content -Path(\"aidlc/a.md\") x",
      "Set-Content -Path./aidlc/a.md x",
    ]) {
      expect(powerShell(command), command).toContain("/p/aidlc/a.md");
      expect(posix(command), command).toContain("/p/aidlc/a.md");
    }
    // A string in a group is that string.
    expect(powerShell("Set-Content -Path ('aidlc\\a.md') x")).toContain("/p/aidlc/a.md");
    // PowerShell runs neither as a write; the POSIX reading still counts them.
    for (const command of ["Set-Content -Path=aidlc/a.md x", "Out-File --FilePath:aidlc/a.md"]) {
      expect(posix(command), command).toContain("/p/aidlc/a.md");
    }
    // A parameter the reader does not know may be a switch: every value counts.
    expect(powerShell("Set-Content -Bogus q notes.md x")).toEqual(
      expect.arrayContaining(["/p/notes.md", "/p/q", "/p/x"]),
    );
    // -Pa could be -Path or -PassThru.
    expect(powerShell("Set-Content -Pa notes.md x")).toEqual(
      expect.arrayContaining(["/p/notes.md", "/p/x"]),
    );
  });

  test("writeTargets: a PowerShell location change moves the reading the way PowerShell does", () => {
    const targets = (command: string): string[] =>
      writeTargets("Bash", { command }, "/p", "powershell")
        .map((path) => path.replaceAll("\\", "/").replace(/^[A-Za-z]:/, ""));
    for (const command of [
      "Set-Location .kiro\\hooks; Set-Content y.json x",
      "cd .kiro\\hooks; Set-Content y.json x",
      "sl -Path .kiro\\hooks; Set-Content y.json x",
      "Set-Location -LiteralPath '.kiro\\hooks'; Set-Content y.json x",
      "Push-Location .kiro; Set-Content hooks\\y.json x",
      "pushd .kiro; 'x' | Tee-Object hooks\\y.json",
      "Write-Output (Set-Location .kiro\\hooks); Set-Content y.json x",
    ]) {
      expect(targets(command), command).toContain("/p/.kiro/hooks/y.json");
    }
    // A positional directory moves the reading once.
    expect(targets("Set-Location .kiro; Set-Content -Path y.json -Value x").sort()).toEqual(["/p/.kiro/y.json", "/p/y.json"]);
    // The reading from the call's cwd stays; history and stack names add nothing.
    expect(targets("Set-Location -; Set-Content -Path y.json -Value x")).toEqual(["/p/y.json"]);
    expect(targets("Set-Location +; Set-Content -Path y.json -Value x")).toEqual(["/p/y.json"]);
    expect(targets("Push-Location -StackName s; Set-Content -Path y.json -Value x")).toEqual(["/p/y.json"]);
    expect(writeTargets("Bash", { command: "pushd +; echo x > y" }, "/p")
      .map((path) => path.replaceAll("\\", "/").replace(/^[A-Za-z]:/, ""))).toEqual(["/p/y"]);
    // ~, $HOME and ${HOME} take a backslash and any case, as PowerShell reads
    // them: from HOME, and on Windows from the user profile instead.
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, T264_HOME: process.env.T264_HOME };
    try {
      process.env.HOME = "/ph";
      process.env.USERPROFILE = "/pu";
      const [profile, other] = process.platform === "win32" ? ["/pu", "/ph"] : ["/ph", "/pu"];
      for (const command of [
        "Set-Content -Path ~\\r\\x -Value v",
        "Set-Content -Path $HOME\\r\\x -Value v",
        "Set-Content -Path $home\\r\\x -Value v",
        "Set-Content -Path $" + "{Home}\\r\\x -Value v",
        "Set-Location ~\\r; Set-Content -Path x -Value v",
      ]) {
        expect(targets(command), command).toContain(`${profile}/r/x`);
        expect(targets(command), command).not.toContain(`${other}/r/x`);
      }
      expect(targets("Set-Location; Set-Content -Path x -Value v")).toContain(`${profile}/x`);
      // No $env: variable is read from the hook's environment: its value never
      // enters a target (and so never a refusal), and a command can reassign it.
      process.env.T264_HOME = "/sentinel-t264";
      for (const command of [
        "Set-Content -Path $env:T264_HOME\\r\\x -Value v",
        "Set-Content -Path $" + "{env:T264_HOME}\\r\\x -Value v",
        "Set-Content -Path $env:HOME\\r\\x -Value v",
        "Set-Location $env:T264_HOME; Set-Content -Path x -Value v",
      ]) {
        expect(targets(command).some((path) => path.includes("sentinel") || path.startsWith("/ph/")), command).toBe(false);
      }
    } finally {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
    // POSIX: bash's cd takes +1 as a directory; pushd's +1 and pushd -n stay put.
    const posix = (command: string): string[] =>
      writeTargets("Bash", { command }, "/p").map((path) => path.replaceAll("\\", "/").replace(/^[A-Za-z]:/, ""));
    expect(posix("cd +1 && echo x > y")).toContain("/p/+1/y");
    expect(posix("pushd +1 && echo x > y")).toEqual(["/p/y"]);
    expect(posix("pushd -n d && echo x > y")).toEqual(["/p/y"]);
    expect(posix("pushd -n -- d && echo x > y")).toEqual(["/p/y"]);
    // The POSIX reading of the same line drops the backslashes.
    expect(writeTargets("Bash", { command: "cd .kiro\\hooks; echo x > y.json" }, "/p")
      .map((path) => path.replaceAll("\\", "/").replace(/^[A-Za-z]:/, ""))).not.toContain("/p/.kiro/hooks/y.json");
  });

  // The plan-approval guard reads the rest of a line from where its first `cd`
  // leads only when the shell is certain to be there when the rest runs.
  test("leadingDirectoryChange follows only a first move it is certain of", () => {
    const root = createTestProject();
    tempDirs.push(root);
    const dir = join(root, "proj");
    mkdirSync(join(dir, "src"), { recursive: true });
    writeFileSync(join(root, "file.txt"), "x\n");
    const q = (word: string) => `'${word}'`;
    const move = (command: string, shell: "posix" | "powershell" = "posix") =>
      leadingDirectoryChange(command, root, shell);
    for (const [command, shell] of [
      [`cd ${q(dir)} && aidlc doctor`, "posix"],
      [`cd -- ${q(dir)}; aidlc doctor`, "posix"],
      [`cd ${q(dir)}\naidlc doctor`, "posix"],
      // A drive letter in either case names the same drive.
      [`cd ${q(dir.replace(/^[A-Z](?=:)/, (drive) => drive.toLowerCase()))} && aidlc doctor`, "posix"],
      [`Set-Location -LiteralPath ${q(dir)} ; aidlc doctor`, "powershell"],
      [`sl ${q(dir)} ; aidlc doctor`, "powershell"],
      [`Push-Location ${q(dir)} ; aidlc doctor`, "powershell"],
    ] as const) {
      const followed = move(command, shell);
      expect(followed?.dir.toLowerCase(), command).toBe(resolve(dir).toLowerCase());
      expect(followed?.rest.trim(), command).toBe("aidlc doctor");
    }
    // Git Bash, Claude Code's shell on Windows, names a drive `/c`; PowerShell
    // reads `/c` as a folder on the current drive.
    if (process.platform === "win32") {
      const gitBash = `/${dir[0].toLowerCase()}${dir.slice(2).replaceAll("\\", "/")}`;
      for (const command of [`cd ${q(gitBash)} && aidlc doctor`, `cd ${gitBash}; aidlc doctor`]) {
        expect(move(command)?.dir.toLowerCase(), command).toBe(resolve(dir).toLowerCase());
      }
      expect(move(`Set-Location ${q(gitBash)} ; aidlc doctor`, "powershell")).toBeNull();
    }
    // Folders the lexer would name but the shell would not enter: bash drops a
    // backslash-newline inside quotes, and does not split a word at U+00A0.
    if (process.platform !== "win32") mkdirSync(join(root, "a\nb"));
    mkdirSync(`${dir}\u00a0`);
    // A relative or computed folder, one that is missing or a file, a second
    // operand or an option, a group, a redirect, a join that runs the rest
    // anyway or elsewhere, a wrapper, POSIX pushd, nothing after the join, and
    // a line whose continuations or blanks the lexer reads differently.
    for (const command of [
      "cd proj && aidlc doctor",
      `cd ${q(`${dir}/src/..`)} && aidlc doctor`,
      `cd ${q(join(root, "missing"))}; aidlc doctor`,
      `cd ${q(join(root, "file.txt"))}; aidlc doctor`,
      `cd ${q(dir)} ${q(dir)} && aidlc doctor`,
      `cd -P ${q(dir)} && aidlc doctor`,
      'cd "$HOME" && aidlc doctor',
      `cd ${q(`${dir}*`)} && aidlc doctor`,
      `(cd ${q(dir)} && aidlc doctor)`,
      `{ cd ${q(dir)}; aidlc doctor; }`,
      `cd ${q(dir)} 2>/dev/null && aidlc doctor`,
      `cd ${q(dir)} || aidlc doctor`,
      `cd ${q(dir)} | aidlc doctor`,
      `cd ${q(dir)} & aidlc doctor`,
      `builtin cd ${q(dir)} && aidlc doctor`,
      `pushd ${q(dir)} && aidlc doctor`,
      `cd ${q(dir)} && `,
      `cd ${q(dir)}`,
      `cd "${join(root, "a\\\nb")}" && aidlc doctor`,
      `cd ${q(dir)}\u00a0 && aidlc doctor`,
    ]) {
      expect(move(command), command).toBeNull();
    }
  });

  // The plan-approval guard follows a `cd` to the project beside a tool named by
  // a relative path only where every move on the line is certain.
  test("certainMoves names where every directory change on a line leads, and nothing where one is not certain", () => {
    const root = createTestProject();
    tempDirs.push(root);
    const dir = join(root, "proj");
    const src = join(dir, "src");
    mkdirSync(src, { recursive: true });
    mkdirSync(`${dir}\u00a0`);
    mkdirSync(`${dir},`);
    for (const [command, shell, moves] of [
      ["cat a; cat b", "posix", []],
      [`cat a; cd '${dir}' && cat b`, "posix", [dir]],
      [`cd '${dir}'; cat a | head -3\ncd '${src}'\ncat b`, "posix", [dir, src]],
      [`cat a; cd '${dir},'; cat b`, "posix", [`${dir},`]],
      [`Get-Content a; Set-Location '${dir}'; pushd '${src}'; cat b`, "powershell", [dir, src]],
      // Git Bash's own spelling of the same folder.
      ...(process.platform === "win32"
        ? [[`cat a; cd /${dir[0].toLowerCase()}${dir.slice(2).replaceAll("\\", "/")}; cat b`, "posix", [dir]] as const]
        : []),
    ] as const) {
      expect(certainMoves(command, root, shell), command).toEqual([...moves]);
    }
    for (const move of [
      "cd proj", "cd ..", "cd", "cd -", "popd", "Pop-Location", `Push-Location '${dir}'`, `pushd '${dir}'`, `env cd '${dir}'`,
      `cd '${join(root, "missing")}'`, `cd '${dir}:'`, `2>/dev/null cd '${dir}'`, `cd '${dir}*'`, `(cd '${dir}')`, `cd '${dir}'\u00a0`,
    ]) {
      expect(certainMoves(`cat a; ${move}; cat b`, root), move).toBeNull();
      expect(certainMoves(`cat a; ${move}; cd '${dir}'; cat b`, root), move).toBeNull();
    }
    expect(certainMoves(`Get-Content a; & { Set-Location '${dir}' }; cat b`, root, "powershell")).toBeNull();
  });

  test("exportsExecutableResolution sees a line that sets where its later commands are looked for", () => {
    for (const command of ["export PATH=/x; a", "cat a && export FOO=1 PATH=/x", "declare -x PATH=/x; a", "typeset PATHEXT=.X; a"]) {
      expect(exportsExecutableResolution(command), command).toBe(true);
    }
    for (const command of ["export FOO=PATH=/x; a", "export PATH; a", "PATH=/x a", "echo export PATH=/x", "npm test"]) {
      expect(exportsExecutableResolution(command), command).toBe(false);
    }
  });

  test("escapesOperator sees an escaped operator outside quotes alone", () => {
    for (const command of [String.raw`printf x\>&1`, String.raw`printf x\<&0`, String.raw`a \| b`, String.raw`a \; b`, String.raw`echo 'a'\&'b'`]) {
      expect(escapesOperator(command), command).toBe(true);
    }
    for (const command of [String.raw`grep 'a\|b' f`, String.raw`grep "a\|b" f`, String.raw`grep -v '^\.claude/\|^aidlc/' f`, String.raw`echo a\ b`, "a | b; c", String.raw`echo "\\" ; b`]) {
      expect(escapesOperator(command), command).toBe(false);
    }
  });

  test("writeTargets: a PowerShell command is read as PowerShell (#1639)", () => {
    const targets = (command: string): string[] =>
      writeTargets("Bash", { command }, "/p", "powershell")
        .map((path) => path.replaceAll("\\", "/").replace(/^[A-Za-z]:/, ""));
    // Backslashes are separators, not escapes, quoted or not.
    for (const command of [
      "Set-Content aidlc\\docs\\a.md x",
      "Set-Content 'aidlc\\docs\\a.md' x",
      "Set-Content \"aidlc\\docs\\a.md\" x",
      "echo x > aidlc\\docs\\a.md",
      "echo x>aidlc\\docs\\a.md",
      "'x' | Tee-Object aidlc\\docs\\a.md",
      "'x' | Out-File -FilePath aidlc\\docs\\a.md -Append",
      "Set-Content ‘aidlc\\docs\\a.md’ x",
      "Set-Content –Path aidlc\\docs\\a.md –Value x",
      "Set-Content `\n  aidlc\\docs\\a.md x",
      "Set-Content `\r\n  aidlc\\docs\\a.md x",
      "sc aidlc\\docs\\a.md x",
      "rm -r -fo aidlc\\docs\\a.md",
      "cp -Path scratch.md -Destination aidlc\\docs\\a.md",
      "git status; Set-Content aidlc\\docs\\a.md x",
      "Write-Output (Set-Content aidlc\\docs\\a.md x)",
      "\"$(Set-Content aidlc\\docs\\a.md x)\"",
      "Get-ChildItem | ForEach-Object { Remove-Item aidlc\\docs\\a.md }",
    ]) {
      expect(targets(command), command).toContain("/p/aidlc/docs/a.md");
    }
    expect(targets("Set-Content aidlc\\a.md,aidlc\\b.md -Value x")).toEqual([
      "/p/aidlc/a.md",
      "/p/aidlc/b.md",
    ]);
    expect(targets("Set-Content 'a,b.md' -Value x")).toEqual(["/p/a,b.md"]);
    expect(targets("Remove-Item -Path:aidlc\\a.md,aidlc\\b.md")).toEqual([
      "/p/aidlc/a.md",
      "/p/aidlc/b.md",
    ]);
    expect(targets("Set-Content 'it''s.md' -Value x")).toEqual(["/p/it's.md"]);
    for (const command of [
      "Set-Content a, aidlc\\a.md x",
      "'x' | Set-Content -- aidlc\\a.md",
      "'x' | Out-File -- aidlc\\a.md",
    ]) {
      expect(targets(command), command).toContain("/p/aidlc/a.md");
    }
    // A cmdlet that takes its path from the pipeline may write anywhere.
    expect(targets("Get-ChildItem aidlc | Remove-Item -Recurse")).toEqual(["/p"]);
    for (const command of [
      // An escaped dash is a value, not a parameter.
      "Set-Content -Value `-Encoding aidlc\\a.md",
      "Set-Content -Value -`Encoding aidlc\\a.md",
      // An escaped --% does not stop parsing.
      "Write-Output `--% ; Remove-Item aidlc\\a.md",
      // The command on the right of an assignment runs.
      "$null = New-Item -ItemType File aidlc\\a.md",
      "$r = Remove-Item aidlc\\a.md",
      "$x.y=Remove-Item aidlc\\a.md",
      "$" + "{x}=Remove-Item aidlc\\a.md",
      "$a[0] =Remove-Item aidlc\\a.md",
      "$a = $b = Remove-Item aidlc\\a.md",
      "$x ??= Remove-Item aidlc\\a.md",
      "$a=$b=Remove-Item aidlc\\a.md",
      "[string]$x=Remove-Item aidlc\\a.md",
      // A [ that does not close a type name is an ordinary character.
      "echo [; Set-Content aidlc\\a.md x",
      // $pwd is $PWD.
      "Set-Content $pwd\\aidlc\\a.md x",
    ]) {
      expect(targets(command), command).toContain("/p/aidlc/a.md");
    }
    // An array continues past the blanks around its commas.
    for (const command of [
      "New-Item -Path scratch, aidlc -Name a.md -ItemType File",
      "New-Item -Path scratch ,aidlc -Name a.md -ItemType File",
      "New-Item -Path scratch,`\n  aidlc -Name a.md -ItemType File",
      "New-Item -Path scratch,\n  aidlc -Name a.md -ItemType File",
    ]) {
      expect(targets(command), command).toEqual(["/p/scratch/a.md", "/p/aidlc/a.md"]);
    }
    // A pipeline path is replaced only by a path named in full.
    expect(targets("Get-Item aidlc\\a.md | Remove-Item -ErrorAction Stop")).toContain("/p");
    expect(targets("Get-ChildItem aidlc | Move-Item -Destination elsewhere")).toContain("/p");
    // Copy-Item reads what is piped to it; only its destination is written.
    expect(targets("Get-ChildItem aidlc | Copy-Item -Destination elsewhere")).toEqual(["/p/elsewhere"]);
    // A destination it cannot read leaves the pipeline's working directory.
    expect(targets("Get-ChildItem aidlc | Copy-Item -Destination $d")).toEqual(["/p"]);
    expect(targets("Get-ChildItem aidlc | Copy-Item -Dest:elsewhere")).toContain("/p");
    // A redirect target is a file name, whatever it looks like.
    expect(targets("echo hi > -notes.md")).toEqual(["/p/-notes.md"]);
    expect(targets("Write-Output a, b")).toEqual([]);
    expect(targets("$a = 1")).toEqual([]);
    // A newline after | continues the pipeline; a ; ends it.
    expect(targets("Get-ChildItem aidlc |\n  Remove-Item -Recurse")).toEqual(["/p"]);
    expect(targets("Get-ChildItem aidlc |\r\n  Remove-Item -Recurse")).toEqual(["/p"]);
    expect(targets("Get-ChildItem aidlc |\n  # all of it\n  Remove-Item -Recurse")).toEqual(["/p"]);
    expect(targets("Get-ChildItem aidlc |; Remove-Item -Recurse")).toEqual([]);
    expect(targets("Get-Item aidlc\\a.md | Set-Content -Value x")).toEqual(["/p"]);
    // Discarded output, merged streams, comments and values write nothing.
    expect(targets("'x' > $null")).toEqual([]);
    expect(targets("Write-Output x 2>&1")).toEqual([]);
    expect(targets("Write-Output x # > aidlc\\docs\\a.md")).toEqual([]);
    expect(targets("& 'C:\\tools\\aidlc.cmd' engine next")).toEqual([]);
    expect(targets("Get-Content aidlc\\docs\\a.md | Select-String x")).toEqual([]);
    // The POSIX reading of the same commands drops the backslashes.
    expect(writeTargets("Bash", { command: "Set-Content aidlc\\docs\\a.md x" }, "/p")
      .map((path) => path.replaceAll("\\", "/").replace(/^[A-Za-z]:/, "")))
      .toEqual(["/p/aidlcdocsa.md", "/p/x"]);
  });
});

// ---------------------------------------------------------------------------
// (b) The shipped hook as a subprocess over a real ledger
// ---------------------------------------------------------------------------

function projBeforeGate(): string {
  const p = createTestProject();
  tempDirs.push(p);
  seedAidlcMemory(p);
  seedStateFile(p, join(FIXTURES_DIR, "state-mid-inception.md"));
  const dir = join(
    seededRecordDir(p),
    "inception",
    "requirements-analysis",
  );
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "requirements.md"), "# Requirements\n");
  writeFileSync(
    join(dir, "requirements-analysis-questions.md"),
    "# Requirements Questions\n",
  );
  return p;
}

function openGate(p: string): void {
  const env = {
    ...process.env,
    AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
    AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
  };
  const r = spawnSync(
    BUN,
    [STATE_TOOL, "gate-start", "requirements-analysis", "--project-dir", p],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
  );
  if ((r.status ?? -1) !== 0) throw new Error(`gate-start failed: ${r.stdout}${r.stderr}`);
}

function recordReview(p: string, verdict: "READY" | "NOT-READY"): void {
  const artifact = raArtifact(p);
  mkdirSync(dirname(artifact), { recursive: true });
  if (!existsSync(artifact)) {
    writeFileSync(artifact, "# Requirements\n", "utf-8");
  } else {
    const current = readFileSync(artifact, "utf-8");
    const reviewStart = current.search(/^## Review[ \t]*$/m);
    if (reviewStart !== -1) {
      writeFileSync(
        artifact,
        `${current.slice(0, reviewStart).replace(/\s+$/, "")}\n`,
        "utf-8",
      );
    }
  }
  const args = [
    LOG_TOOL,
    "review",
    "--stage",
    "requirements-analysis",
    "--reviewer",
    "aidlc-product-lead-agent",
    "--iteration",
    "1",
    "--project-dir",
    p,
  ];
  const env = {
    ...process.env,
    AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
  };
  const requested = spawnSync(BUN, args, { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env });
  if ((requested.status ?? -1) !== 0) {
    throw new Error(`review request failed: ${requested.stdout}${requested.stderr}`);
  }
  const { reviewFile } = JSON.parse(requested.stdout ?? "{}") as {
    reviewFile: string;
  };
  mkdirSync(dirname(join(p, reviewFile)), { recursive: true });
  writeFileSync(
    join(p, reviewFile),
    `**Verdict:** ${verdict}\n**Reviewer:** aidlc-product-lead-agent\n**Iteration:** 1\n\n### Findings\n\nFixture review.\n`,
    "utf-8",
  );
  const completed = spawnSync(BUN, [...args, "--verdict", verdict], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env,
  });
  if ((completed.status ?? -1) !== 0) {
    throw new Error(
      `review completion failed: ${completed.stdout}${completed.stderr}`,
    );
  }
}

function reject(p: string): void {
  const env = {
    ...process.env,
    AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
    AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
    AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
  };
  const r = spawnSync(
    BUN,
    [STATE_TOOL, "reject", "requirements-analysis", "--feedback", "change it", "--project-dir", p],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
  );
  if ((r.status ?? -1) !== 0) throw new Error(`reject failed: ${r.stdout}${r.stderr}`);
}

function runHook(
  p: string,
  payload: Record<string, unknown>,
  env: Record<string, string> = {},
): { code: number; stderr: string } {
  const r = spawnSync(BUN, [HOOK], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    input: JSON.stringify(payload),
    env: { ...process.env, CLAUDE_PROJECT_DIR: p, ...env },
    encoding: "utf-8",
  });
  return { code: r.status ?? -1, stderr: r.stderr ?? "" };
}

/** Claude Code's one tool-call registration, as its settings.json runs it, over this tree's checks. */
function runToolCallGroup(p: string, payload: Record<string, unknown>): { code: number; stderr: string } {
  const r = spawnSync(BUN, [join(DIST_CLAUDE, "tools", "aidlc.ts"), "engine", "hook", "guard-tool-call"], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    input: JSON.stringify(payload),
    env: { ...process.env, CLAUDE_PROJECT_DIR: p },
    encoding: "utf-8",
  });
  return { code: r.status ?? -1, stderr: r.stderr ?? "" };
}

function raArtifact(p: string): string {
  return join(seededRecordDir(p), "inception", "requirements-analysis", "requirements.md");
}

function writePayload(file: string): Record<string, unknown> {
  return { hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: file } };
}

describe("t264 (b) Claude Code's PowerShell tool (#4698)", () => {
  test("after READY, a PowerShell write of the frozen artifact is refused through the tool-call group; a read runs", () => {
    const p = projBeforeGate();
    const file = raArtifact(p);
    const powerShell = (command: string) => ({
      hook_event_name: "PreToolUse",
      tool_name: "PowerShell",
      tool_input: { command },
      cwd: p,
    });
    const write = `Set-Content -Path '${file}' -Value changed`;
    expect(runToolCallGroup(p, powerShell(write)).code).toBe(0);

    recordReview(p, "READY");
    openGate(p);
    const blocked = runToolCallGroup(p, powerShell(write));
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("review-freeze");
    const read = runToolCallGroup(p, powerShell(`Get-Content -Path '${file}'`));
    expect(read.code, read.stderr).toBe(0);
    // The Bash spelling is refused as before.
    expect(
      runToolCallGroup(p, { ...powerShell(`echo changed > '${file}'`), tool_name: "Bash" }).code,
    ).toBe(2);
  });
});

describe("t264 (b) shipped-hook lifecycle over a real ledger", () => {
  test("allow before any receipt; block after READY; release on GATE_REJECTED; re-block after fresh READY", () => {
    const p = projBeforeGate();
    const file = raArtifact(p);

    expect(runHook(p, writePayload(file)).code).toBe(0);

    recordReview(p, "READY");
    openGate(p);
    const blocked = runHook(p, writePayload(file));
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain("review-freeze");
    expect(blocked.stderr).toContain(
      "If this is a reviewer suggestion, quote it at the gate",
    );
    expect(blocked.stderr).toContain(
      'When the person already said what should change for stage "requirements-analysis"',
    );
    expect(blocked.stderr).toContain("their exact text unchanged");
    expect(readAllAuditShards(p)).toContain("**Event**: REVIEW_FREEZE_BLOCKED");

    // A recorded gate rejection resets the receipt floor: the freeze lifts
    // with no manual release (the revision path is never frozen).
    reject(p);
    expect(runHook(p, writePayload(file)).code).toBe(0);

    recordReview(p, "READY");
    const revise = spawnSync(
      BUN,
      [STATE_TOOL, "revise", "requirements-analysis", "--project-dir", p],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: {
          ...process.env,
          AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
          AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
        },
      },
    );
    if ((revise.status ?? -1) !== 0) {
      throw new Error(`revise failed: ${revise.stdout}${revise.stderr}`);
    }
    expect(runHook(p, writePayload(file)).code).toBe(2);
  });

  // An issue report is likely asked while a review freezes a document: its steps write only the report folder.
  test("the issue report's steps pass while a review freezes the stage's documents", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    openGate(p);
    expect(runHook(p, writePayload(raArtifact(p))).code).toBe(2);
    const out = `${p}/aidlc/diagnostics/issue-reports/20261130-010203`;
    for (const command of [
      `aidlc engine issue-report collect --project "${p}"`,
      `aidlc engine issue-report hide --out "${out}"`,
      `aidlc engine issue-report finish --out "${out}"`,
      "aidlc engine issue-report collect --project .",
      "aidlc engine issue-report hide --out aidlc/diagnostics/issue-reports/20261130-010203",
    ]) {
      const bash = { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command } };
      expect(runHook(p, bash).code, command).toBe(0);
    }
  });

  test("a session started under a named agent is offered the check's switch; its subagent is not", () => {
    // Claude Code 2.1.312: the session's agent in agent_type on its own calls,
    // agent_id on a subagent's, CLAUDE_CODE_SESSION_ID = the payload's session_id.
    const session = "c9911951-01b9-4524-b912-93aeefda2d8b";
    const remedyOps = (caller: Record<string, unknown>): string[] => {
      const p = projBeforeGate();
      recordReview(p, "READY");
      openGate(p);
      const refused = runHook(
        p,
        { ...writePayload(raArtifact(p)), session_id: session, ...caller },
        { CLAUDE_CODE_SESSION_ID: session },
      );
      expect(refused.code).toBe(2);
      return refusalRecords(p).flatMap((record) =>
        ((JSON.parse(record) as { refusal?: { remedies?: { op: string }[] } }).refusal?.remedies ?? [])
          .map((remedy) => remedy.op)
      );
    };
    expect(remedyOps({})).toContain("lower-fence");
    expect(remedyOps({ agent_type: "claude" })).toContain("lower-fence");
    expect(remedyOps({ agent_type: "general-purpose", agent_id: "a8a30d0b327881676" })).not.toContain("lower-fence");
  });

  test("advisory NOT-READY is terminal and freezes until the human gate", () => {
    const p = projBeforeGate();
    recordReview(p, "NOT-READY");
    openGate(p);
    expect(runHook(p, writePayload(raArtifact(p))).code).toBe(2);
  });

  test("a non-produces write under a READY receipt is untouched", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    openGate(p);
    const diary = join(seededRecordDir(p), "inception", "requirements-analysis", "memory.md");
    expect(runHook(p, writePayload(diary)).code).toBe(0);
  });

  test("Edit and MultiEdit block like Write; Read never blocks", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    openGate(p);
    const file = raArtifact(p);
    for (const tool of ["Edit", "MultiEdit"]) {
      expect(
        runHook(p, { hook_event_name: "PreToolUse", tool_name: tool, tool_input: { file_path: file } }).code,
      ).toBe(2);
    }
    expect(
      runHook(p, { hook_event_name: "PreToolUse", tool_name: "Read", tool_input: { file_path: file } }).code,
    ).toBe(0);
  });

  // The traceability check's write mode writes the table its --output-path
  // names, a declared output of the stage, so after a terminal receipt it is
  // frozen like any other write of that table; the check alone only reads it.
  test("the table the traceability tool starts is a write of its --output-path", () => {
    const hostPath = (value: string): string => resolve(value);
    expect(writeTargets("Bash", {
      command: "bun .claude/tools/aidlc.ts engine sensor-traceability --stage user-stories --output-path aidlc/t/traceability.json --write-upstream",
    }, "/p")).toEqual([hostPath("/p/aidlc/t/traceability.json")]);
    expect(writeTargets("Bash", {
      command: "aidlc engine sensor-traceability --write-upstream --output-path=/a/traceability.json --stage user-stories",
    })).toEqual([hostPath("/a/traceability.json")]);
    expect(writeTargets("Bash", {
      command: "bun run .kiro/tools/aidlc-sensor-traceability.ts --stage user-stories --output-path /a/traceability.json --write-upstream",
    })).toEqual([hostPath("/a/traceability.json")]);
    expect(writeTargets("Bash", {
      command: "bun .claude/tools/aidlc.ts engine sensor-traceability --stage user-stories --output-path /a/traceability.json",
    })).toEqual([]);

    const p = projBeforeGate();
    const table = join(dirname(raArtifact(p)), "traceability.json");
    recordReview(p, "READY");
    openGate(p);
    const bash = (command: string) => runHook(p, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: p });
    const blocked = bash(`bun .claude/tools/aidlc.ts engine sensor-traceability --stage requirements-analysis --output-path ${JSON.stringify(table)} --write-upstream`);
    expect(blocked.code).toBe(2);
    expect(blocked.stderr).toContain(table);
    expect(bash(`bun .claude/tools/aidlc.ts engine sensor-traceability --stage requirements-analysis --output-path ${JSON.stringify(table)}`).code).toBe(0);
  });

  test("shell redirections to produces[] block without false-positive read operands", () => {
    const p = projBeforeGate();
    const file = raArtifact(p);
    recordReview(p, "READY");
    openGate(p);
    const rel = relative(p, file).replace(/\\/g, "/");
    for (const command of [
      `printf "change" >> ${JSON.stringify(file)}`,
      `printf "change">>${JSON.stringify(file)}`,
      `printf "change" >> "$PWD/${rel}"`,
      `cp --target-directory=${JSON.stringify(dirname(file))} /tmp/requirements.md`,
      `cp /tmp/requirements.md ${JSON.stringify(file)} 2>&1`,
      `cp /tmp/requirements.md ${JSON.stringify(file)} 2>&-`,
      `cp /tmp/requirements.md ${JSON.stringify(file)} 2>& 1`,
      `mv ${JSON.stringify(file)} /tmp/review-freeze-moved`,
      `install -dv ${JSON.stringify(file)} /tmp/review-freeze-directory`,
      `truncate -s 1 -o ${JSON.stringify(file)}`,
      `command truncate -s 0 ${JSON.stringify(file)}`,
      `sed -i 's/change/changed/' ${JSON.stringify(file)} /tmp/review-freeze-other`,
      `perl -pi -e 's/change/changed/' ${JSON.stringify(file)} /tmp/review-freeze-other`,
    ]) {
      const blocked = runHook(p, {
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        cwd: p,
      });
      expect(blocked.code, command).toBe(2);
      expect(blocked.stderr, command).toContain(file);
    }

    for (const command of [
      `cat ${JSON.stringify(file)}`,
      `cat ${JSON.stringify(file)} 2>&1`,
      `sed -n '1p' ${JSON.stringify(file)}`,
      `cp ${JSON.stringify(file)} /tmp/review-freeze-copy`,
      `cp ${JSON.stringify(file)} /tmp/review-freeze-copy 2>&1`,
      `cp --target-directory=/tmp ${JSON.stringify(file)}`,
      `cp /tmp/requirements.md ${JSON.stringify(
        join(p, "unrelated", "inception", "requirements-analysis"),
      )}`,
      `truncate -r ${JSON.stringify(file)} /tmp/review-freeze-output`,
      `sed --version; cat ${JSON.stringify(file)}`,
    ]) {
      expect(
        runHook(p, {
          hook_event_name: "PreToolUse",
          tool_name: "Bash",
          tool_input: { command },
          cwd: p,
        }).code,
        command,
      ).toBe(0);
    }
  });

  // Codex's shell apply_patch names the files its patch writes: a reviewed
  // document is frozen against it as against printf.
  test("a shell apply_patch of a reviewed document is frozen as a redirect is", () => {
    const p = projBeforeGate();
    const file = raArtifact(p);
    recordReview(p, "READY");
    openGate(p);
    const rel = relative(p, file).replace(/\\/g, "/");
    const patch = `*** Begin Patch\n*** Update File: ${rel}\n@@\n-a\n+b\n*** End Patch`;
    for (const command of [`apply_patch <<'PATCH'\n${patch}\nPATCH`, `apply_patch '${patch}'`, `applypatch <<"PATCH"\n${patch}\nPATCH`]) {
      const blocked = runHook(p, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: p });
      expect(blocked.code, command).toBe(2);
      expect(blocked.stderr, command).toContain(file);
    }
    const other = `*** Begin Patch\n*** Add File: notes/other.md\n+x\n*** End Patch`;
    expect(runHook(p, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `apply_patch <<'PATCH'\n${other}\nPATCH` }, cwd: p }).code).toBe(0);
  });

  test("fail-open: empty ledger, malformed stdin, and the off-switch all allow", () => {
    const empty = createTestProject();
    tempDirs.push(empty);
    expect(runHook(empty, writePayload("/x/requirements-analysis/requirements.md")).code).toBe(0);

    const p = projBeforeGate();
    recordReview(p, "READY");
    openGate(p);
    const r = spawnSync(BUN, [HOOK], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: "not json",
      env: { ...process.env, CLAUDE_PROJECT_DIR: p },
      encoding: "utf-8",
    });
    expect(r.status ?? -1).toBe(0);
    expect(
      runHook(p, writePayload(raArtifact(p)), { AIDLC_DISABLE_REVIEW_FREEZE_HOOK: "1" }).code,
    ).toBe(0);
  });

  test("no state file: writes after a command that runs before any intent allow and log no hook failure", () => {
    // knowledge onboard (like plugin select) writes the space's audit ledger
    // before any intent exists, so the ledger gate passes and there is no state.
    const p = createTestProject();
    tempDirs.push(p);
    writeFileSync(join(p, "api.md"), "# Team API rules\n\nUse REST.\n");
    const onboard = spawnSync(BUN, [join(DIST_CLAUDE, "tools", "aidlc.ts"), "engine", "knowledge", "onboard", "api.md"], {
      cwd: p,
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      env: { ...process.env, CLAUDE_PROJECT_DIR: p },
      encoding: "utf-8",
    });
    expect(onboard.status ?? -1, `${onboard.stdout}${onboard.stderr}`).toBe(0);
    expect(readAllAuditShards(p)).not.toBe("");
    const records = () => readdirSync(join(p, "aidlc"), { recursive: true }).map(String);
    expect(records().filter((path) => basename(path) === "aidlc-state.md")).toEqual([]);

    for (const payload of [
      { ...writePayload(join(p, "notes.md")), cwd: p },
      { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "rm api.md" }, cwd: p },
    ]) {
      expect(runHook(p, payload)).toEqual({ code: 0, stderr: "" });
    }
    expect(records().filter((path) => basename(path) === "review-freeze.drops")).toEqual([]);
  });

  test("a completed stage's artifacts are not frozen (state checkbox filter)", () => {
    // state-mid-inception has intent-capture SKIPPED and earlier ideation
    // stages completed - a write to a completed reviewer-bearing stage's
    // produces path must pass even if a stale receipt existed. Use user-stories
    // marked [x] via approve after review to prove the filter end-to-end.
    const p = projBeforeGate();
    recordReview(p, "READY");
    openGate(p);
    const env = {
      ...process.env,
      AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
      AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
      AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
    };
    const approve = spawnSync(
      BUN,
      [STATE_TOOL, "approve", "requirements-analysis", "--user-input", "Approve", "--project-dir", p],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
    );
    expect(approve.status ?? -1).toBe(0);
    // Stage now [x]: its produces paths are permanent record, not frozen.
    expect(runHook(p, writePayload(raArtifact(p))).code).toBe(0);
  });

  // The person's pick at the "Blocking gate sensor failure" question, as
  // stage-protocol-sensors.md has the agent record it.
  function pickAtBlockingSensor(p: string, details: string): void {
    logTool(p, [
      "decision", "--stage", "requirements-analysis", "--decision", "Blocking gate sensor failure",
      "--options", "Fix findings,Override blocking sensors",
    ]);
    personSays(p, "fix them first");
    logTool(p, ["answer", "--stage", "requirements-analysis", "--details", details]);
  }

  test("Fix findings at a blocking sensor opens the reviewed document; the gate then needs a fresh review", () => {
    const p = projBeforeGate();
    const file = raArtifact(p);
    recordReview(p, "READY");
    expect(runHook(p, writePayload(file)).code).toBe(2);

    pickAtBlockingSensor(p, "Fix findings");
    expect(runHook(p, writePayload(file)).code).toBe(0);

    // The review before the fix no longer covers the document, so the retried
    // report hands the agent a fresh review, at the first pass again.
    const retried = spawnSync(
      BUN,
      [ORCH_TOOL, "report", "--stage", "requirements-analysis", "--result", "awaiting-approval", "--project-dir", p],
      {
        timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
        encoding: "utf-8",
        env: { ...process.env, AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1" },
      },
    );
    const step = JSON.parse((retried.stdout ?? "").trim().split("\n").at(-1) ?? "{}") as Record<string, unknown>;
    expect(step.agent_work, `${retried.stdout}${retried.stderr}`).toBe(true);
    expect(opsOf(step)).toEqual(["request-review"]);
    expect(JSON.stringify(step.remedies)).toContain("--iteration 1");
    recordReview(p, "READY");
    openGate(p);
    expect(runHook(p, writePayload(file)).code).toBe(2);
  });

  test("a pick recorded as its number reads as the option it names", () => {
    for (const [details, code] of [["1", 0], ["2", 2]] as const) {
      const p = projBeforeGate();
      recordReview(p, "READY");
      pickAtBlockingSensor(p, details);
      expect(runHook(p, writePayload(raArtifact(p))).code, details).toBe(code);
    }
  });
});

// ---------------------------------------------------------------------------
// (c) Registration pins per harness
// ---------------------------------------------------------------------------

describe("t264 (c) harness registration", () => {
  test("Claude settings.json wires the hook in the shared PreToolUse group", () => {
    for (const root of [
      join(REPO_ROOT, "harness", "claude"),
      join(REPO_ROOT, "dist", "claude", ".claude"),
    ]) {
      const s = JSON.parse(readFileSync(join(root, "settings.json"), "utf-8")) as {
        hooks?: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>;
      };
      // One process runs the PreToolUse checks (#2066): the freeze is a member
      // of the guard group, with its own matcher.
      const group = (s.hooks?.PreToolUse ?? []).find((g) =>
        (g.hooks ?? []).some((h) => (h.command ?? "").includes("hook guard-tool-call")),
      );
      expect(group, root).toBeDefined();
      expect(
        (s.hooks?.PreToolUse ?? []).some((g) =>
          (g.hooks ?? []).some((h) => (h.command ?? "").includes("hook review-freeze"))
        ),
        root,
      ).toBe(false);
      const member = (hookGroupMembers("guard-tool-call") ?? [])
        .find((entry) => entry.hook === "review-freeze");
      for (const tool of ["Write", "Edit", "Bash"]) {
        expect(group?.matcher, `${root} ${tool}`).toContain(tool);
        expect(new RegExp(member?.matcher ?? "$^").test(tool), `${root} ${tool}`).toBe(true);
      }
    }
  });

  test("Codex hooks.json runs the freeze inside the guard-tool-call group; the adapter has the case", () => {
    const hooksJson = readFileSync(join(REPO_ROOT, "dist", "codex", ".codex", "hooks.json"), "utf-8");
    // One PreToolUse process runs the five checks (#2066): the freeze is a
    // member of guard-tool-call, not a handler of its own.
    expect(hooksJson).toContain("adapter codex guard-tool-call");
    expect(hooksJson).not.toContain("adapter codex review-freeze");
    const adapter = readFileSync(
      join(REPO_ROOT, "harness", "codex", "hooks", "aidlc-codex-adapter.ts"),
      "utf-8",
    );
    expect(adapter).toContain('case "review-freeze"');
    // Delete File / Move to are sibling mutations of the receipt exactly like
    // an Update - the fan-out must include them (patchedTargets).
    expect(adapter.split('case "review-freeze"')[1].split("case ")[0]).toContain("patchedTargets(command)");
    expect(adapter).toMatch(/function patchedTargets[\s\S]*?"Delete" \|\| target\.kind === "Move"/);
  });

  test("Copilot's shared tool guard invokes review-freeze", () => {
    const adapter = readFileSync(
      join(REPO_ROOT, "harness", "copilot", "hooks", "aidlc-copilot-adapter.ts"),
      "utf-8",
    );
    expect(adapter).toContain('"aidlc-review-freeze.ts"');
    expect(adapter).toContain("mutationTargetsOf");
  });

  test("Kiro CLI registers freeze and invalidation on every writable agent", () => {
    for (const root of [
      join(REPO_ROOT, "harness", "kiro", "agents"),
      join(REPO_ROOT, "dist", "kiro", ".kiro", "agents"),
    ]) {
      const configs = readdirSync(root).filter((name) => name.endsWith(".json"));
      for (const name of configs) {
        const agent = JSON.parse(readFileSync(join(root, name), "utf-8")) as {
          tools?: string[];
          hooks?: {
            preToolUse?: Array<{ matcher?: string; command?: string }>;
            postToolUse?: Array<{ matcher?: string; command?: string }>;
          };
        };
        if (!(agent.tools ?? []).includes("fs_write")) continue;
        const pre = agent.hooks?.preToolUse ?? [];
        const post = agent.hooks?.postToolUse ?? [];
        expect(
          pre.some((h) => h.matcher === "fs_write" && h.command?.includes("review-freeze")),
          `${root}/${name}: fs_write freeze`,
        ).toBe(true);
        expect(
          pre.some((h) => h.matcher === "execute_bash" && h.command?.includes("review-freeze")),
          `${root}/${name}: execute_bash freeze`,
        ).toBe(true);
        expect(
          post.some((h) => h.matcher === "fs_write" && h.command?.includes("audit-and-sensors")),
          `${root}/${name}: fs_write invalidation feed`,
        ).toBe(true);
      }
    }
    const adapter = readFileSync(
      join(REPO_ROOT, "harness", "kiro", "hooks", "aidlc-kiro-adapter.ts"),
      "utf-8",
    );
    expect(adapter).toContain('target === "review-freeze"');
  });

  test("opencode plugin calls the core hook for write/edit/apply_patch", () => {
    const plugin = readFileSync(
      join(REPO_ROOT, "harness", "opencode", "plugin", "aidlc-opencode-adapter.ts"),
      "utf-8",
    );
    expect(plugin).toContain("aidlc-review-freeze.ts");
    expect(plugin).toContain("review-freeze: this write would invalidate");
  });

  test("Cursor adapter runs review-freeze in its fail-closed preToolUse guard chain", () => {
    const adapter = readFileSync(
      join(REPO_ROOT, "harness", "cursor", "hooks", "aidlc-cursor-adapter.ts"),
      "utf-8",
    );
    expect(adapter).toContain('file: "aidlc-review-freeze.ts"');
    expect(adapter).toContain('input: claudeShaped("PreToolUse", reviewerToolName)');
  });

  test("Kiro IDE runs review-freeze as its own member of the guard card", () => {
    // Kiro shows a card per hook run, so the freeze runs inside the one
    // PreToolUse card (#2022) as a target of its own beside plan-approval-guard,
    // not a branch of it; the card runs every member even after one refuses.
    for (const root of [
      join(REPO_ROOT, "harness", "kiro-ide", "hooks"),
      join(REPO_ROOT, "dist", "kiro-ide", ".kiro", "hooks"),
    ]) {
      const manifest = JSON.parse(readFileSync(join(root, "aidlc-guard-tool-call.json"), "utf-8")) as {
        hooks: Array<{ trigger: string; matcher?: string; action: { command: string } }>;
      };
      expect(manifest.hooks).toHaveLength(1);
      expect(manifest.hooks[0].trigger).toBe("PreToolUse");
      expect(manifest.hooks[0].action.command).toEndWith(" engine adapter kiro-ide guard-tool-call");
    }
    // It runs for the write and shell tools the adapter forwards (t218 pins
    // that the two sets agree), not for reads.
    const member = KIRO_HOOK_GROUPS["guard-tool-call"].find((m) => m.target === "review-freeze");
    const matcher = new RegExp(member?.matcher ?? "^$");
    expect(matcher.test("fs_write") && matcher.test("execute_bash")).toBe(true);
    expect(matcher.test("read_file")).toBe(false);
    expect(existsSync(join(REPO_ROOT, "dist", "kiro-ide", ".kiro", "hooks", "aidlc-review-freeze.ts"))).toBe(true);
    const adapter = readFileSync(
      join(REPO_ROOT, "harness", "kiro-ide", "hooks", "aidlc-kiro-adapter.ts"),
      "utf-8",
    );
    expect(adapter).toContain('case "review-freeze":');
  });
});

// ---------------------------------------------------------------------------
// (d) The Kiro IDE adapter route
// ---------------------------------------------------------------------------

const KIRO_IDE_TREE = join(REPO_ROOT, "dist", "kiro-ide", ".kiro");

function runKiroIde(
  p: string,
  target: string,
  payload: Record<string, unknown>,
  envOverrides: NodeJS.ProcessEnv = {},
): { code: number; stderr: string } {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    CLAUDE_PROJECT_DIR: p,
    AIDLC_COMPILED_EXECUTABLE: "",
    ...envOverrides,
  };
  delete env.USER_PROMPT;
  const r = spawnSync(BUN, [join(p, ".kiro", "hooks", "aidlc-kiro-adapter.ts"), target], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    input: JSON.stringify({ hook_event_name: "PreToolUse", cwd: p, session_id: "sess_t264-ide", ...payload }),
    env,
    encoding: "utf-8",
  });
  return { code: r.status ?? -1, stderr: r.stderr ?? "" };
}

describe("t264 (d) Kiro IDE adapter route", () => {
  test("Kiro write and shell tools reach the freeze; reads and other paths do not", () => {
    const p = projBeforeGate();
    cpSync(KIRO_IDE_TREE, join(p, ".kiro"), { recursive: true });
    const file = raArtifact(p);
    const write = { tool_name: "fs_write", tool_input: { path: file, text: "# Changed\n" } };
    expect(runKiroIde(p, "review-freeze", write).code).toBe(0);
    recordReview(p, "READY");
    openGate(p);
    for (const call of [
      write,
      { tool_name: "str_replace", tool_input: { path: file, oldStr: "# Requirements", newStr: "# Changed" } },
      { tool_name: "fs_append", tool_input: { path: file, text: "more\n" } },
      { tool_name: "delete_file", tool_input: { explanation: "remove it", targetFile: file } },
      { tool_name: "execute_bash", tool_input: { command: `echo changed > '${file}'` } },
    ]) {
      const r = runKiroIde(p, "review-freeze", call);
      expect(r.code, call.tool_name).toBe(2);
      expect(r.stderr, call.tool_name).toContain("review-freeze");
    }
    // A relative redirect resolves from the shell call's own cwd.
    const relative = runKiroIde(p, "review-freeze", {
      tool_name: "execute_bash",
      tool_input: { command: "echo changed > requirements.md", cwd: dirname(file) },
    });
    expect(relative.code).toBe(2);
    expect(relative.stderr).toContain("review-freeze");
    // So does one after a literal cd or pushd, from wherever that leaves the shell.
    const reviewedDir = relativePath(p, dirname(file));
    for (const command of [
      `cd '${reviewedDir}' && echo changed > requirements.md`,
      `pushd '${dirname(reviewedDir)}' && echo changed > '${basename(dirname(file))}/requirements.md'`,
    ]) {
      const r = runKiroIde(p, "review-freeze", { tool_name: "execute_bash", tool_input: { command, cwd: p } });
      expect(r.code, command).toBe(2);
      expect(r.stderr, command).toContain("review-freeze");
    }
    // An execute_pwsh command reaches the freeze marked as PowerShell, so a
    // backslash path (in Tee-Object too) and Set-Location read the way PowerShell runs them.
    const backslashed = reviewedDir.replaceAll("/", "\\");
    for (const command of [
      `Set-Content ${backslashed}\\requirements.md changed`,
      `'changed' | Tee-Object ${backslashed}\\requirements.md`,
      `Set-Location ${backslashed}; Set-Content requirements.md changed`,
      `Push-Location -Path ${backslashed}; sc requirements.md changed`,
    ]) {
      const r = runKiroIde(p, "review-freeze", { tool_name: "execute_pwsh", tool_input: { command, cwd: p } });
      expect(r.code, command).toBe(2);
      expect(r.stderr, command).toContain("review-freeze");
    }
    expect(runKiroIde(p, "review-freeze", {
      tool_name: "execute_pwsh",
      tool_input: { command: `Set-Location ${backslashed}; Set-Content notes.md x`, cwd: p },
    }).code).toBe(0);
    const home = { HOME: p, USERPROFILE: p };
    for (const command of [
      `Set-Content $HOME\\${backslashed}\\requirements.md changed`,
      `Set-Content ~\\${backslashed}\\requirements.md changed`,
    ]) {
      const r = runKiroIde(p, "review-freeze", { tool_name: "execute_pwsh", tool_input: { command, cwd: p } }, home);
      expect(r.code, command).toBe(2);
      expect(r.stderr, command).toContain("review-freeze");
    }
    expect(runKiroIde(p, "review-freeze", { tool_name: "read_file", tool_input: { path: file } }).code).toBe(0);
    expect(runKiroIde(p, "review-freeze", {
      tool_name: "fs_write",
      tool_input: { path: join(dirname(file), "notes.md"), text: "x" },
    }).code).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// (d) The refusal names `next`, and the next `next` asks the recovery question
// ---------------------------------------------------------------------------
//
// The hook says what was refused and names `next`; the question waits in the
// refusal record and the next `next` asks it once, unless it no longer stands
// (the stage was approved or sent back, the check was lowered) or another
// question is already open. When no turn of the person's stands behind the
// write, it was the agent's own, and the first refusal hands the agent its own
// step instead: leave the document and quote the change at the gate.

const ORCH_TOOL = join(DIST_CLAUDE, "tools", "aidlc-orchestrate.ts");

function nextDirective(p: string, env: Record<string, string> = {}): Record<string, unknown> {
  const r = spawnSync(BUN, [ORCH_TOOL, "next", "--project-dir", p], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: { ...process.env, ...env },
  });
  const line = (r.stdout ?? "").trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new Error(`next printed no directive: ${r.status}\n${r.stdout}\n${r.stderr}`);
  }
}

function approveStage(p: string): void {
  const r = spawnSync(
    BUN,
    [STATE_TOOL, "approve", "requirements-analysis", "--project-dir", p],
    {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: {
        ...process.env,
        AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS: "1",
        AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "1",
        AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1",
      },
    },
  );
  if ((r.status ?? -1) !== 0) throw new Error(`approve failed: ${r.stdout}${r.stderr}`);
}

function refusalRecords(p: string): string[] {
  const dir = join(seededRecordDir(p), ".aidlc-engine", "guard-refusals");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).sort().map((name) => readFileSync(join(dir, name), "utf-8"));
}

function refusedWrite(p: string): string {
  const refused = runHook(p, writePayload(raArtifact(p)));
  expect(refused.code).toBe(2);
  return refused.stderr;
}

const PERSON = {
  AIDLC_SESSION_OVERRIDE: "01995000-7a11-7000-8000-000000000264",
  AIDLC_SKIP_HUMAN_PRESENCE_GUARD: "0",
  AIDLC_UNATTENDED: "0",
};

// The person's message, as the human-turn hook records it; returns the id of
// the message it kept.
function personSays(p: string, prompt: string): string {
  const said = spawnSync(BUN, [join(DIST_CLAUDE, "tools", "aidlc.ts"), "engine", "hook", "record-human-turn"], {
    cwd: p,
    input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: PERSON.AIDLC_SESSION_OVERRIDE, prompt }),
    env: { ...process.env, ...PERSON, CLAUDE_PROJECT_DIR: p, AIDLC_PROJECT_DIR: p },
    encoding: "utf-8",
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
  });
  expect(said.status, said.stderr).toBe(0);
  const turn = readAuditShardEvents(p).filter((row) => row.event === "HUMAN_TURN").at(-1);
  const id = turn === undefined ? null : auditBlockField(turn.block, "Message Id");
  expect(id).not.toBeNull();
  return id as string;
}

function logTool(p: string, args: string[]): void {
  const r = spawnSync(BUN, [LOG_TOOL, ...args, "--project-dir", p], {
    timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    encoding: "utf-8",
    env: process.env,
  });
  expect(r.status, `${r.stdout}${r.stderr}`).toBe(0);
}

// The refused file as the hook prints it is in the platform's own path form (on
// Windows, backslashes and the project folder as the hook resolved it), so only
// the sentence around it is compared.
const sentenceAroundTarget = (stderr: string) => stderr.replace(/review-freeze: "[^"]*"/, 'review-freeze: "<file>"');

const opsOf = (directive: Record<string, unknown>) => (directive.remedies as { op: string }[]).map((remedy) => remedy.op);
const AFTER_THE_REVIEW = { kind: "print", message: expect.stringContaining("No further review pass follows") };

describe("t264 (d) the refusal names next; next asks the recovery question", () => {
  test("the refusal says what was refused and the step to take, with no JSON line", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    const stderr = refusedWrite(p);
    expect(stderr).toContain("its latest review is final");
    expect(stderr.split("\n").filter((line) => line.trim().startsWith("{"))).toEqual([]);
    expect(stderr).not.toContain('"ask_type"');
    expect(stderr.trim()).toMatch(/ Next: `[^`\n]*orchestrate[^`\n]* next`\.$/);
  });

  test("when no turn of the person's stands behind the write, the next `next` hands the agent its own step, once; a repeat asks the person", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    refusedWrite(p);
    const own = nextDirective(p);
    expect(own).toMatchObject({
      kind: "ask",
      ask_type: "guard-recovery",
      agent_work: true,
      stage: "requirements-analysis",
      reason_codes: ["REVIEW_FREEZE_ACTIVE"],
    });
    expect(opsOf(own)).toEqual(["present-findings-at-gate"]);
    // The review is final, so the step after it is the one its verdict named: on to the gate.
    expect(nextDirective(p)).toMatchObject(AFTER_THE_REVIEW);
    refusedWrite(p);
    const asked = nextDirective(p);
    expect(asked).toMatchObject({
      kind: "ask",
      ask_type: "guard-recovery",
      stage: "requirements-analysis",
      reason_codes: ["REVIEW_FREEZE_ACTIVE"],
      question: "Requirements Analysis still can't go ahead as things stand: which way would you like to go on?",
    });
    expect(asked.agent_work).toBeUndefined();
    expect(opsOf(asked)).toEqual(["request-changes", "lower-fence"]);
    expect(nextDirective(p)).toMatchObject(AFTER_THE_REVIEW);
  });

  // The person spoke since the last decision, or answered the agent's question
  // ("apply the reviewer's suggestion?" "yes, add them"): they may have asked for
  // the edit, so the first refusal is their question, as it always was, and the
  // sentence the tool shows them is the same either way.
  test("a write the person may have asked for keeps their question; the refusal reads the same", () => {
    const silent = projBeforeGate();
    recordReview(silent, "READY");
    const sentence = sentenceAroundTarget(refusedWrite(silent));
    expect(sentence).toContain('review-freeze: "<file>" is this stage\'s output document');
    const spoke = projBeforeGate();
    recordReview(spoke, "READY");
    personSays(spoke, "add the missing FR IDs to the requirements");
    const answered = projBeforeGate();
    recordReview(answered, "READY");
    logTool(answered, [
      "decision", "--stage", "requirements-analysis",
      "--decision", "Apply the reviewer's suggestion to the requirements?", "--options", "Yes,No",
    ]);
    personSays(answered, "yes, add them");
    logTool(answered, ["answer", "--stage", "requirements-analysis", "--details", "yes, add them"]);
    for (const [label, p] of [["spoke", spoke], ["answered", answered]] as const) {
      expect(sentenceAroundTarget(refusedWrite(p)), label).toBe(sentence);
      const asked = nextDirective(p);
      expect(asked, label).toMatchObject({
        kind: "ask",
        ask_type: "guard-recovery",
        question: "Requirements Analysis can't go ahead as things stand: which way would you like to go on?",
      });
      expect(asked.agent_work, label).toBeUndefined();
      expect(opsOf(asked), label).toEqual(["request-changes", "lower-fence"]);
    }
  });

  test("relaxed and off: the check stands aside and leaves nothing to ask", () => {
    for (const policy of ["relaxed", "off"]) {
      const p = projBeforeGate();
      const statePath = join(seededRecordDir(p), "aidlc-state.md");
      writeFileSync(statePath, setGuardPolicyLine(readFileSync(statePath, "utf-8"), `${policy} (set by you)`));
      recordReview(p, "READY");
      expect(runHook(p, writePayload(raArtifact(p))).code, policy).toBe(0);
      expect(refusalRecords(p), policy).toEqual([]);
    }
  });

  // A live run picked Request Changes on this question after saying what should
  // change, and was asked "What should change?" again: a published question binds
  // only words given after it. Asked without publication, the pick is
  // carried out with the person's own words.
  test("the question is not published, so the person's own words carry their Request Changes", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    personSays(p, "the requirements should say an empty name prints hello there");
    refusedWrite(p);
    expect(nextDirective(p)).toMatchObject({ kind: "ask", ask_type: "guard-recovery" });
    const answered = spawnSync(
      BUN,
      [LOG_TOOL, "answer", "--stage", "requirements-analysis", "--checkpoint", "guard-recovery",
        "--details", "request-changes", "--project-dir", p],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: process.env },
    );
    expect(answered.status, `${answered.stdout}${answered.stderr}`).toBe(0);
    expect(JSON.parse(answered.stdout.trim().split("\n").at(-1) ?? "{}")).toMatchObject({ recorded: null });
  });

  test("a Stop-hook probe reads the question without taking it", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    refusedWrite(p);
    const before = refusalRecords(p);
    expect(nextDirective(p, { AIDLC_STOP_HOOK_PROBE: "1" })).toMatchObject({
      kind: "ask",
      ask_type: "guard-recovery",
    });
    expect(refusalRecords(p)).toEqual(before);
    expect(nextDirective(p)).toMatchObject({ kind: "ask", ask_type: "guard-recovery" });
  });

  test("an open gate's question comes first, and approving the stage retires the recovery question", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    refusedWrite(p);
    openGate(p);
    expect(nextDirective(p).ask_type).not.toBe("guard-recovery");
    approveStage(p);
    const after = nextDirective(p);
    expect(after.ask_type).not.toBe("guard-recovery");
    expect(after.stage).not.toBe("requirements-analysis");
  });

  test("sending the stage back retires the recovery question", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    openGate(p);
    refusedWrite(p);
    reject(p);
    expect(nextDirective(p).ask_type).not.toBe("guard-recovery");
  });

  test("a lowered review-freeze check retires the recovery question", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    refusedWrite(p);
    expect(
      nextDirective(p, { AIDLC_DISABLE_REVIEW_FREEZE_HOOK: "1" }).ask_type,
    ).not.toBe("guard-recovery");
  });

  // The person picks "Turn this check off" by its number. The choice tells the
  // agent to run its command naming the message that reply came in, so the
  // check is recorded as theirs.
  test("the turn-it-off choice picked by its number: the check is off, set by you", () => {
    const p = projBeforeGate();
    recordReview(p, "READY");
    personSays(p, "add the missing FR IDs to the requirements");
    refusedWrite(p);
    const asked = nextDirective(p, PERSON);
    const remedies = asked.remedies as { op: string; action: string }[];
    const at = remedies.findIndex((remedy) => remedy.op === "lower-fence");
    expect(at, JSON.stringify(asked)).toBeGreaterThan(-1);
    expect(remedies[at].action).toContain(`\`--message '${MESSAGE_SLOT}'\` added${MESSAGE_FILL}`);
    expect(remedies[at].action).not.toContain("--person-words");
    const dispatcher = join(DIST_CLAUDE, "tools", "aidlc.ts");
    const picked = personSays(p, String(at + 1));
    const off = spawnSync(BUN, [
      dispatcher, "engine", "config", "set", "guard.review-freeze", "off", "--message", picked, "--project-dir", p,
    ], {
      cwd: p,
      env: { ...process.env, ...PERSON, CLAUDE_PROJECT_DIR: p },
      encoding: "utf-8",
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
    });
    expect(off.status, `${off.stdout}${off.stderr}`).toBe(0);
    const state = readFileSync(join(seededRecordDir(p), "aidlc-state.md"), "utf-8");
    expect(state).toMatch(/^- \*\*Guards Off\*\*: review-freeze \(set by you\)$/m);
  });

  test("every conductor runs the step a hook refusal names", () => {
    const missing: string[] = [];
    for (const harness of ["claude", "kiro", "kiro-ide", "codex", "cursor", "opencode", "copilot"]) {
      const rel = join("harness", harness, "skills", "aidlc", "SKILL.md");
      const body = readConductorSurface(rel);
      if (!body.includes(HOOK_REFUSAL_NEXT_RULE)) missing.push(rel);
    }
    expect(missing).toEqual([]);
  });
});

const HOOK_REFUSAL_NEXT_RULE =
  "A hook refusal that ends with `Next:` and a command names your next step: run that command and act on " +
  "the directive it returns; never retry the refused call.";


// ---------------------------------------------------------------------------
// (e) The open review file is never held by the freeze
// ---------------------------------------------------------------------------
//
// A write to an open request's review file goes through under every Guard
// Policy, whoever writes it: the person's "do it anyway" is theirs to make.
// Who wrote the bytes is settled on the record instead: the reviewer's
// SUBAGENT_COMPLETED row carries the digest of what it left, and the verdict
// records a changed file as an edited review (`Review Edited After Reviewer`),
// which the gate says in one line. Pinned here so a refusal is not added back.

describe("t264 (e) the open review file is never held by the freeze", () => {
  test("a main-session write to the open request's review file passes after the reviewer finished, with no REVIEW_FREEZE_BLOCKED row", () => {
    const p = projBeforeGate();
    const request = spawnSync(
      BUN,
      [LOG_TOOL, "review", "--stage", "requirements-analysis", "--reviewer", "aidlc-product-lead-agent", "--iteration", "1", "--project-dir", p],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: { ...process.env, AIDLC_SKIP_SUMMARY_CONFIRMATION_GUARD: "1" } },
    );
    if ((request.status ?? -1) !== 0) throw new Error(`review request failed: ${request.stdout}${request.stderr}`);
    const { reviewFile } = JSON.parse(request.stdout ?? "{}") as { reviewFile: string };
    const file = join(p, reviewFile);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, "**Verdict:** READY\n**Reviewer:** aidlc-product-lead-agent\n**Iteration:** 1\n\n### Findings\n\nFixture review.\n", "utf-8");
    const finished = spawnSync(BUN, [join(DIST_CLAUDE, "hooks", "aidlc-log-subagent.ts")], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      input: JSON.stringify({ hook_event_name: "SubagentStop", agent_type: "aidlc-product-lead-agent", agent_id: "r1" }),
      env: { ...process.env, CLAUDE_PROJECT_DIR: p },
      encoding: "utf-8",
    });
    if ((finished.status ?? -1) !== 0) throw new Error(`SubagentStop hook failed: ${finished.stderr}`);
    // The conductor (no agent_type), the person's own hands: the write passes.
    expect(runHook(p, writePayload(file)).code).toBe(0);
    expect(runHook(p, { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: file, old_string: "READY", new_string: "NOT-READY" } }).code).toBe(0);
    expect(runHook(p, { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: `printf 'x' > '${file}'` } }).code).toBe(0);
    expect(readAllAuditShards(p)).not.toContain("**Event**: REVIEW_FREEZE_BLOCKED");
  });
});
