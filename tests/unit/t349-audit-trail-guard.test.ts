// covers: hook:aidlc-state-transition-guard, hook:aidlc-plan-approval-guard
//
// The audit trail under <record>/audit/ is tool-owned: every row is appended by
// an owning tool or hook through appendAuditBlockAtPath. The runtime-integrity
// check shared by the state-transition and plan-approval guards refuses a
// direct write into an audit directory from the model's file-write tools and
// from shell commands, names the owning engine commands instead, and leaves
// reads and the framework's own commands alone. The second block pins the
// protocol prose so the hand-written shard instructions that motivated the
// guard (a stray `$(cat .aidlc-clone-id).md` shard in a live Windows run)
// cannot come back.

import { NATIVE_FIXTURE_SETUP_TIMEOUT_MS } from "../harness/test-budget.ts";
import { afterAll, beforeAll, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  AUDIT_TRAIL_REFUSAL,
  RUNTIME_INTEGRITY_REFUSAL,
  refuseRuntimeIntegrityViolation,
  runtimeIntegrityViolationKind,
  violatesRuntimeIntegrity,
} from "../../dist/claude/.claude/hooks/runtime-integrity.ts";
import { shellHomes } from "../../dist/claude/.claude/hooks/review-freeze-command.ts";
import {
  cleanupTestProject,
  createTestProject,
  seedAuditFile,
  seededAuditDir,
  seededAuditShard,
  seededRecordDir,
} from "../harness/fixtures.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const REPO_ROOT = join(import.meta.dir, "..", "..");
const HOOKS = join(REPO_ROOT, "dist", "claude", ".claude", "hooks");
const STATE_TRANSITION_GUARD = join(HOOKS, "aidlc-state-transition-guard.ts");
const PLAN_APPROVAL_GUARD = join(HOOKS, "aidlc-plan-approval-guard.ts");

// A representative record-relative audit directory; the classifier is anchored
// on this layout, not on the bare `audit` segment.
const CWD = "/work/proj";
const RECORD = "aidlc/spaces/default/intents/260925-login";
const AUDIT = `${RECORD}/audit`;
const SHARD = `${AUDIT}/host-fixturecloneid01.md`;
// A claimed team Unit's checkout keeps its whole log here, out of commits.
const LOCAL_RECORD = `${RECORD}/.aidlc-engine/audit/host-fixturecloneid01.md`;

function kind(
  tool_name: string,
  tool_input: Record<string, unknown>,
  cwd = CWD,
): string | null {
  return runtimeIntegrityViolationKind({
    hook_event_name: "PreToolUse",
    tool_name,
    tool_input,
    cwd,
  } as never);
}

function bash(command: string, cwd = CWD): string | null {
  return kind("Bash", { command }, cwd);
}

function runHook(
  hook: string,
  payload: Record<string, unknown>,
  cwd: string,
): { status: number | null; stdout: string; stderr: string } {
  const env = { ...process.env };
  delete env.AIDLC_STATE_TRANSITION_OWNER;
  delete env.AIDLC_ALLOW_DIRECT_STATE_TRANSITIONS;
  const r = spawnSync(process.execPath, [hook], {
    input: JSON.stringify({ hook_event_name: "PreToolUse", cwd, ...payload }),
    encoding: "utf-8",
    cwd,
    env,
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("t349 audit trail guard: file-write tools", () => {
  test("a Write, Edit, MultiEdit, or NotebookEdit into an audit directory is refused as an audit violation", () => {
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ["Write", { file_path: SHARD }, CWD],
      ["Write", { file_path: `${CWD}/${AUDIT}/$(cat .aidlc-clone-id).md` }, CWD],
      ["Write", { file_path: `${AUDIT}/host-fixturecloneid01.md.bak` }, CWD],
      ["Edit", { file_path: SHARD, old_string: "a", new_string: "b" }, CWD],
      ["MultiEdit", { edits: [{ file_path: "notes.md" }, { file_path: `${AUDIT}/x.md` }] }, CWD],
      ["NotebookEdit", { notebook_path: `${AUDIT}/x.ipynb` }, CWD],
      // The bare space shard directory, used before an intent record exists.
      ["Write", { file_path: "aidlc/spaces/default/intents/audit/space.md" }, CWD],
      // A relative target resolved against a cwd inside the record.
      ["Write", { file_path: "audit/host.md" }, `${CWD}/${RECORD}`],
      ["Write", { file_path: LOCAL_RECORD }, CWD],
      ["Edit", { file_path: LOCAL_RECORD, old_string: "a", new_string: "b" }, CWD],
      ["Write", { file_path: ".aidlc-engine/audit/host.md" }, `${CWD}/${RECORD}`],
    ];
    for (const [tool, input, cwd] of cases) {
      expect(kind(tool, input, cwd), JSON.stringify(input)).toBe("audit");
    }
  });

  test("Windows spellings classify like POSIX ones: backslashes, drive letters, case", () => {
    for (const path of [
      String.raw`C:\proj\aidlc\spaces\default\intents\260925-login\audit\host-abc.md`,
      String.raw`c:\proj\AIDLC\Spaces\default\Intents\260925-login\AUDIT\host-abc.md`,
      "c:/proj/aidlc/spaces/default/intents/260925-login/audit/host-abc.md",
      String.raw`\\server\share\proj\aidlc\spaces\team\intents\audit\space.md`,
      String.raw`C:\proj\aidlc\spaces\default\intents\260925-login\.aidlc-engine\audit\host-abc.md`,
      String.raw`c:\proj\AIDLC\Spaces\default\Intents\260925-login\.AIDLC-ENGINE\Audit\host-abc.md`,
    ]) {
      expect(kind("Write", { file_path: path }), path).toBe("audit");
      expect(kind("Edit", { file_path: path, old_string: "a", new_string: "b" }), path).toBe("audit");
    }
  });

  test("writes beside the audit directory and a project's own audit folders are allowed", () => {
    for (const path of [
      `${RECORD}/aidlc-state.md`,
      `${RECORD}/inception/requirements-analysis/requirements.md`,
      `${RECORD}/inception/requirements-analysis/requirements-analysis-questions.md`,
      `${RECORD}/audit-notes.md`,
      `${RECORD}/construction/audit/log.md`,
      `${RECORD}/.aidlc-engine/reviews/functional-design/review.md`,
      `${RECORD}/.aidlc-engine/audit-notes.md`,
      "aidlc/spaces/default/memory/project.md",
      "src/audit/service.ts",
      "docs/audit/README.md",
      String.raw`C:\proj\src\audit\service.ts`,
    ]) {
      expect(kind("Write", { file_path: path, content: "x" }), path).toBeNull();
      expect(kind("Edit", { file_path: path, old_string: "a", new_string: "b" }), path).toBeNull();
    }
  });

  test("reads of the audit directory are not write targets", () => {
    expect(kind("Read", { file_path: SHARD })).toBeNull();
    expect(kind("Grep", { pattern: "GATE_APPROVED", path: AUDIT })).toBeNull();
    expect(kind("Glob", { pattern: `${AUDIT}/*.md` })).toBeNull();
  });

  test("a script the model writes is judged on the trail it names, not on an audit folder beside a word it cannot place", () => {
    const deploy = (line: string): string => [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'BUCKET="$ARTIFACT_BUCKET"',
      line,
      "",
    ].join("\n");
    const written = (line: string, cwd = CWD): string | null =>
      kind("Write", { file_path: "infra/aws/deploy.sh", content: deploy(line) }, cwd);
    for (const line of [
      'cp ./reports/report.json "s3://$BUCKET/audit/"',
      'echo done | tee "$OUT/audit/summary.txt"',
      'cp ./reports/report.json "$OUT/" && echo ./audit/done',
      'tar czf "$BACKUP" ./reports/audit/',
    ]) {
      expect(written(line), line).toBeNull();
      expect(written(line, `${CWD}/${RECORD}`), line).toBeNull();
    }
    for (const line of [
      `echo x >> ${AUDIT}/$(date +%s).md`,
      `echo x >> "${AUDIT}/host-$(date +%s).md"`,
      `echo x >> ${RECORD}/.aidlc-engine/audit/host-$(date +%s).md`,
    ]) {
      expect(written(line), line).toBe("audit");
    }
    expect(bash('echo x >> "$OUT/audit/host.md"')).toBe("audit");
  });

  test("a refusal names the path that matched, for a guarded write and for content that reaches hooks", () => {
    const captured = (input: Record<string, unknown>): string => {
      const original = process.stderr.write;
      let out = "";
      process.stderr.write = ((chunk: unknown) => {
        out += String(chunk);
        return true;
      }) as typeof process.stderr.write;
      try {
        expect(refuseRuntimeIntegrityViolation({
          hook_event_name: "PreToolUse",
          cwd: CWD,
          ...input,
        } as never)).toBe(true);
      } finally {
        process.stderr.write = original;
      }
      return out;
    };
    expect(captured({ tool_name: "Write", tool_input: { file_path: "aidlc/.aidlc-engine/sessions/foo.json" } }))
      .toContain("Matched: aidlc/.aidlc-engine/sessions/foo.json.");
    expect(captured({
      tool_name: "Write",
      tool_input: {
        file_path: "infra/aws/deploy.sh",
        content: "printf x > .claude/hooks/aidlc-write-audit-log.ts\n",
      },
    })).toContain("Matched: .claude/hooks/aidlc-write-audit-log.ts.");
    const reader = captured({
      tool_name: "Write",
      tool_input: {
        file_path: "scripts/read.sh",
        content: `python3 -c "print(open('aidlc/.aidlc-engine/sessions/messages/a.json').read())"\n`,
      },
    });
    expect(reader).toContain("To read one of these files, use your file-reading tool or run `cat <file>` by itself, not inside code such as python -c or bash -c.");
    expect(reader).toContain("(Scripts the agent writes or runs may not import these hooks either.) Matched: scripts/read.sh.");
    const trail = captured({
      tool_name: "Write",
      tool_input: { file_path: "infra/aws/deploy.sh", content: `#!/bin/sh\necho x >> ${AUDIT}/$(date +%s).md\n` },
    });
    expect(trail).toContain(AUDIT_TRAIL_REFUSAL);
    expect(trail).toContain("Matched: ");
    expect(captured({ tool_name: "Bash", tool_input: { command: `echo x >> ${SHARD}` } }))
      .toContain(`Matched: ${SHARD}.`);
    expect(captured({ tool_name: "Bash", tool_input: { command: 'echo x >> "$R/audit/host.md"' } }))
      .toContain("Matched: $R/audit/host.md.");
  });

  test("runtime records still classify as runtime, ahead of the audit class", () => {
    expect(kind("Write", { file_path: "aidlc/.aidlc-engine/sessions/foo.json" })).toBe("runtime");
    expect(bash("echo x > aidlc/.aidlc-engine/sessions/foo.json")).toBe("runtime");
    expect(violatesRuntimeIntegrity({
      hook_event_name: "PreToolUse",
      tool_name: "Write",
      tool_input: { file_path: SHARD },
      cwd: CWD,
    } as never)).toBe(true);
  });
});

describe("t349 audit trail guard: shell commands", () => {
  // Codex's shell apply_patch writes the files its patch names, so a patch
  // naming a shard is refused as a redirect to it is; one naming the record's
  // own files, or a source file, is not this guard's.
  test("a shell apply_patch whose patch names a shard is refused; the record's own files are not", () => {
    const patch = (path: string) => `*** Begin Patch\n*** Update File: ${path}\n@@\n+x\n*** End Patch`;
    for (const command of [
      `apply_patch <<'PATCH'\n${patch(SHARD)}\nPATCH`,
      `applypatch <<"PATCH"\n${patch(LOCAL_RECORD)}\nPATCH\n`,
      `apply_patch <<-'PATCH'\n${patch(SHARD).replace(/^/gm, "\t")}\n\tPATCH`,
      `apply_patch '${patch(SHARD)}'`,
    ]) {
      expect(bash(command), command).toBe("audit");
    }
    for (const path of [`${RECORD}/construction/code-generation/code-generation-plan.md`, `${RECORD}/inception/requirements-analysis/requirements.md`, "src/app.ts"]) {
      expect(bash(`apply_patch <<'PATCH'\n${patch(path)}\nPATCH`), path).toBeNull();
    }
  });

  test("a shell apply_patch heredoc's body is data: a stage document's Markdown is not read as a redirect", () => {
    const doc = `${RECORD}/inception/architecture-design/doc.md`;
    const patch = (lines: string[]) => `apply_patch <<'PATCH'\n*** Begin Patch\n*** Add File: ${doc}\n${lines.map((l) => `+${l}`).join("\n")}\n*** End Patch\nPATCH`;
    for (const line of ["Scale out when traffic > $5 a day.", "Alarm when retries > 3?", "> **Note** the region.", "> `x` is the key.", "A -->|$5| B"]) {
      expect(bash(patch([line, "more"])), line).toBeNull();
    }
    expect(bash(patch(["<!-- Text fallback: a caller sends a body. -->"]))).toBeNull();
  });

  test("shell appends, overwrites, copies, moves, removals, and directory creation aimed at a shard are refused", () => {
    for (const command of [
      `cat >> ${SHARD} <<'EOF'\n## Questions: Feasibility\n**Timestamp**: 2026-09-25T00:00:00Z\nEOF`,
      `echo x >> ${SHARD}`,
      `echo x >> ${LOCAL_RECORD}`,
      `rm ${LOCAL_RECORD}`,
      `printf '%s\\n' x > ${SHARD}`,
      `printf x | tee -a ${SHARD}`,
      `sed -i 's/a/b/' ${SHARD}`,
      `cp note.md ${AUDIT}/`,
      `cp note.md ${SHARD}`,
      `mv ${SHARD} ${SHARD}.bak`,
      `mv ${AUDIT} ${RECORD}/audit-old`,
      `rm ${SHARD}`,
      `rm -rf ${AUDIT}`,
      `mkdir -p ${AUDIT}`,
      `touch ${SHARD}`,
      `truncate -s 0 ${SHARD}`,
      `dd if=/dev/zero of=${SHARD}`,
      `bash -c 'echo x >> ${SHARD}'`,
      `sh -c "printf x >> ${SHARD}"`,
      // The live incident: a shard named by a command substitution.
      `echo x >> ${AUDIT}/$(cat aidlc/.aidlc-engine/clone-id).md`,
      `echo x >> "${AUDIT}/$(hostname)-$(cat aidlc/.aidlc-engine/clone-id).md"`,
      // Quoted Windows spellings and the PowerShell cmdlets the parser knows.
      `Set-Content -Path 'C:\\proj\\aidlc\\spaces\\default\\intents\\260925-login\\audit\\host.md' -Value y`,
      `Add-Content -Path "C:\\proj\\aidlc\\spaces\\default\\intents\\260925-login\\audit\\host.md" -Value y`,
      `echo y | Out-File "C:\\proj\\aidlc\\spaces\\default\\intents\\260925-login\\audit\\host.md" -Append`,
      `echo x >> "C:\\proj\\aidlc\\spaces\\default\\intents\\260925-login\\audit\\host.md"`,
      `echo x >> C:/proj/AIDLC/Spaces/default/Intents/260925-login/Audit/host.md`,
      `Remove-Item -Path 'C:\\proj\\aidlc\\spaces\\default\\intents\\260925-login\\audit'`,
    ]) {
      expect(bash(command), command).toBe("audit");
    }
  });

  test("reads and redirects elsewhere pass, and so do the framework's own audit-writing commands", () => {
    for (const command of [
      `cat ${SHARD}`,
      `grep -rn GATE_APPROVED ${AUDIT}/`,
      `ls -la ${AUDIT}`,
      `tail -n 40 ${SHARD}`,
      `sed -n '1,20p' ${SHARD}`,
      `sort ${AUDIT}/*.md > /tmp/all.md`,
      `cp ${SHARD} /tmp/`,
      `bun .claude/tools/aidlc-log.ts decision --stage feasibility --decision "How would you like to answer the questions?" --options "Guide me,I'll edit the file,Chat"`,
      `bun .claude/tools/aidlc.ts engine log answer --stage feasibility --details "see ${SHARD} for context"`,
      `aidlc engine log review --stage feasibility --reviewer aidlc-product-lead-agent --iteration 1`,
      `aidlc engine audit append-raw "Error: probe" "**Severity**: Low\\n**Description**: probe note"`,
      `bun .claude/tools/aidlc-audit.ts append ERROR_LOGGED --field Details=x --project-dir ${CWD}`,
      `bun .claude/tools/aidlc-audit.ts audit-merge --slug login --project-dir ${CWD}`,
      `bun .claude/tools/aidlc-orchestrate.ts report --stage feasibility --result approved --user-input Approve`,
      `bun .claude/tools/aidlc-log.ts answer --stage feasibility --details y 2>&1 | tee /tmp/log.txt`,
      `bun .claude/tools/aidlc-utility.ts doctor --project-dir ${CWD} > /dev/null`,
    ]) {
      expect(bash(command), command).toBeNull();
    }
  });

  test("a write the parser cannot place fails closed when it could reach an audit directory", () => {
    // The shared target parser drops words carrying shell variables or globs
    // and resolves relative words against the hook's cwd, not a `cd` earlier
    // in the command. For the audit trail that gap would let a forged
    // HUMAN_TURN land in a shard, so each of these is refused.
    for (const command of [
      `echo x >> $RECORD/audit/host.md`,
      `echo x >> "\${RECORD}/audit/host.md"`,
      `echo x >> ${AUDIT}/*.md`,
      `cd ${RECORD} && echo x >> audit/host.md`,
      `pushd ${RECORD} && printf x | tee -a audit/host.md`,
      `P=${SHARD}; echo x >> $P`,
      `P="${SHARD}"; echo x >> "$P"`,
      `D=aud; E=it; echo x >> ${RECORD}/\${D}\${E}/host.md`,
      `export R=${RECORD}; cd "$R" && echo x >> audit/host.md`,
      `R=${RECORD}; echo x >> "$R/audit/host.md"`,
      `P=$(ls -d ${AUDIT}); echo x >> "$P/host.md"`,
      // Quotes and escapes the shell joins still form the audit segment.
      `P=${RECORD}/aud""it/host.md; printf forged >> "$P"`,
      `P=${RECORD}/au'd'it/host.md; printf forged >> "$P"`,
      `P=${RECORD}/au\\dit/host.md; printf forged >> "$P"`,
      `P="${RECORD}/aud"it/host.md; printf forged >> "$P"`,
      `printf forged >> ${RECORD}/aud""it/host.md`,
      `printf forged >> ${RECORD}/au\\dit/host.md`,
      // A line continuation or a command substitution can assemble the segment.
      `printf forged >> ${RECORD}/au\\\ndit/host.md`,
      `P=${RECORD}/au\\\ndit/host.md; printf forged >> "$P"`,
      `P=${RECORD}/$(printf au)dit/host.md; printf forged >> "$P"`,
      `printf forged >> "${RECORD}/$(printf au)dit/host.md"`,
      `P=${RECORD}/aud; P+=it/host.md; printf forged >> "$P"`,
      // A later safe reassignment does not hide the write that used the shard.
      `P=${SHARD}; printf forged >> "$P"; P=notes.md`,
      `P=notes.md; P=${SHARD}; printf forged >> "$P"; P=notes.md`,
      `cd "$(ls -d aidlc/spaces/*/intents/*/ | head -1)" && echo x >> audit/host.md`,
      // An unquoted backslash path is read with POSIX escape semantics by the
      // shared parser, but a PowerShell host would write the shard.
      `echo x >> C:\\proj\\aidlc\\spaces\\default\\intents\\260925-login\\audit\\host.md`,
    ]) {
      expect(bash(command), command).toBe("audit");
    }
  });

  test("BSD sed's separate suffix word is not read as a file the edit writes (#4625)", () => {
    // macOS sed takes -i's suffix as its own word (`-i ''`, `-i .bak`), so the
    // word after it is the expression. An expression the parser cannot place
    // (`*`, `?`, `$`, a backquote) must not be refused as an unplaceable write.
    const DOC = `${RECORD}/construction/code-generation/code-summary.md`;
    for (const command of [
      `sed -i '' 's/CI.*21/done/' ${DOC}`,
      `sed -i '' 's/CI ?21/done/' ${DOC}`,
      `sed -i '' 's/end$/done/' ${DOC}`,
      "sed -i '' 's/`x`/y/' " + DOC,
      `sed -i .bak 's/CI.*21/done/' ${DOC}`,
      `sed -Ei '' 's/CI.*21/done/' ${DOC}`,
      `sed -i "" 's/CI.*21/done/' ${DOC}`,
      `sed -n -i '' 's/CI/done/p' ${DOC}`,
      `sed -i '' -E 's/CI.*21/done/' ${DOC}`,
      `sed -i .bak -e 's/CI.*21/done/' ${DOC}`,
      `sed -i .orig 's/end$/done/' ${DOC} ${RECORD}/aidlc-state.md`,
      // The controls from the report, which already ran.
      `sed -i '' 's/CI/done/' ${DOC}`,
      `sed -i '' -e 's/CI.*21/done/' ${DOC}`,
      `sed -i.bak 's/CI.*21/done/' ${DOC}`,
      `sed -i 's/CI.*21/done/' ${DOC}`,
      `sed -i '' 's/CI.*21/done/' src/notes.md`,
    ]) {
      expect(bash(command), command).toBeNull();
    }
    // A real write of the shard stays refused in either reading. GNU sed reads
    // `-i ''` as an empty program, so a lone word after it is a file it edits,
    // and so is a placeable word in the expression's place.
    for (const command of [
      `sed -i '' 's/CI.*21/done/' ${SHARD}`,
      `sed -i '' ${SHARD}`,
      `sed -Ei '' ${SHARD}`,
      `sed -i '' ${SHARD} ${DOC}`,
      `sed -i .bak 's/CI.*21/done/' ${SHARD}`,
      `sed -i .bak 's/CI.*21/done/' ${DOC} ${SHARD}`,
      `P=${SHARD}; sed -i '' "$P"`,
      `cd ${RECORD} && sed -i '' "$F"`,
      // With -e or -f, GNU sed edits the word after -i that BSD takes as the suffix.
      `sed -i ./${SHARD} -e 's/a/b/'`,
      `sed -Ei ./${SHARD} --expression='s/a/b/' ${DOC}`,
      `sed -i ./${SHARD} -f prog.sed`,
      `cd ${RECORD}/construction && sed -i ../audit/host-fixturecloneid01.md -e 's/a/b/'`,
      // With -n, GNU's empty program empties every file it edits.
      `P=${SHARD}; sed -ni '' "$P" ${DOC}`,
      `P=${SHARD}; sed -i '' --quiet "$P" ${DOC}`,
      `sed -i '' 's/CI.*21/done/' ${AUDIT}/*.md`,
      `sed --in-place '' ${SHARD}`,
      `sed --in-place '' 's/CI.*21/done/' ${DOC}`,
      `sed -i -- '' ${SHARD}`,
    ]) {
      expect(bash(command), command).toBe("audit");
    }
  });

  test("the project's own folders and an audit command are not the audit trail", () => {
    // A project under a folder named audit, a project named for audits, and a
    // dependency audit, each with a write the parser cannot place.
    const underAudit = "/work/audit/proj";
    for (const [command, cwd] of [
      [`cd ${underAudit} && npm test > "$TEST_LOG"`, underAudit],
      [`npm test > ${underAudit}/build/test-$(date +%s).log`, underAudit],
      [`cd ${underAudit} && npm test > ${underAudit}/build/test-$(date +%s).log`, `${underAudit}/src`],
      [`cd /work/audit-service && npm test > "$(mktemp)"`, "/work/audit-service"],
      [`npm audit --json > "$REPORT"`, CWD],
      [`npm audit --json > npm-audit-$(date +%F).json`, CWD],
      [`npm audit --json > "$AUDIT/report.json"`, CWD],
      [`AUDIT=$(mktemp -d); npm audit --json > "$AUDIT/report.json"`, CWD],
      [`cd C:\\work\\audit\\proj && npm test > "$TEST_LOG"`, "C:\\work\\audit\\proj"],
      [`echo x > C:/work/audit/proj/build/$(date +%s).log`, "C:\\work\\audit\\proj"],
      [`npm test > "${underAudit}/build/$(date +%s).log"`, underAudit],
      [`npm test > '${underAudit}/build/'$(date +%s).log`, underAudit],
    ]) {
      expect(bash(command, cwd), command).toBeNull();
    }
    // The trail itself stays refused from there, and a folder is cut only
    // where a word starts: `/audit` inside `$R/audit/` or `"$R"/audit` is not it.
    for (const [command, cwd] of [
      [`cd ${underAudit} && echo x >> "$R/audit/host.md"`, underAudit],
      [`echo x >> ${underAudit}/${AUDIT}/$(hostname).md`, underAudit],
      [`npm audit --json > ${RECORD}/audit/$(date +%s).md`, underAudit],
      [`P=$R/aud""it/host.md; printf forged >> "$P"`, underAudit],
      [`cd "$R/audit" && echo x >> "$F"`, underAudit],
      [`echo x >> $R/audit/host.md`, "/audit/proj"],
      [`cd /audit/proj && echo x >> "$R/audit/host.md"`, "/audit/proj"],
      [`cd "$R"/audit && echo x >> "$F"`, "/audit/proj"],
      [`echo x >> "$R"\\audit\\host.md`, "/audit/proj"],
      ["echo x >> C:\\work\\audit\\proj\\aidlc\\spaces\\default\\intents\\260925-login\\audit\\host.md", "C:\\work\\audit\\proj"],
    ]) {
      expect(bash(command, cwd), command).toBe("audit");
    }
  });

  test("the project's own folders spelled from the home folder are not the audit trail either", () => {
    // The home folder the hook reads, the one shellHomes says `~` and $HOME name.
    const proj = join(shellHomes(false)[0], "audit", "proj");
    for (const command of [
      "npm test > ~/audit/proj/build/test-$(date +%s).log",
      "npm test > ~\\audit\\proj\\build\\test-$(date +%s).log",
      "npm test > $HOME/audit/proj/build/test-$(date +%s).log",
      `npm test > \${HOME}/audit/proj/build/test-$(date +%s).log`,
      'cd ~/audit/proj && npm test > "$TEST_LOG"',
    ]) {
      expect(bash(command, proj), command).toBeNull();
    }
    for (const command of [
      `echo x >> ~/audit/proj/${AUDIT}/$(hostname).md`,
      `echo x >> $HOME/audit/proj/${AUDIT}/$(hostname).md`,
    ]) {
      expect(bash(command, proj), command).toBe("audit");
    }
  });

  test("a PowerShell write into the audit folder by a computed name stays refused", () => {
    const command = 'Set-Location C:\\proj\\aidlc\\spaces\\default\\intents\\260925-login\\audit; ' +
      'Add-Content -Path "$(Get-Date -Format yyyyMMdd).md" -Value x';
    for (const shell of [undefined, "powershell"]) {
      expect(runtimeIntegrityViolationKind({
        hook_event_name: "PreToolUse",
        tool_name: "Bash",
        tool_input: { command },
        cwd: "C:\\proj",
        ...(shell ? { aidlc_shell: shell } : {}),
      } as never), shell ?? "posix").toBe("audit");
    }
    expect(bash("cd C:\\proj\\aidlc\\spaces\\default\\intents\\260925-login\\audit && echo x >> $(hostname).md", "C:\\proj"))
      .toBe("audit");
    expect(bash("cd C:\\proj\\aidlc\\spaces\\default\\intents\\260925-login && cd audit && echo x >> $(hostname).md", "C:\\proj"))
      .toBe("audit");
    // A Windows path into the workspace that names no audit folder keeps the shared policy, as before.
    expect(runtimeIntegrityViolationKind({
      hook_event_name: "PreToolUse",
      tool_name: "Bash",
      tool_input: { command: 'Copy-Item C:\\proj\\aidlc\\spaces\\default\\memory\\team.md "$env:TEMP\\team.md"' },
      cwd: "C:\\proj",
      aidlc_shell: "powershell",
    } as never)).toBeNull();
    expect(bash('cd C:\\proj\\aidlc\\spaces\\default\\intents\\260925-login && echo y > "$OUT"', "C:\\proj")).toBeNull();
  });

  test("a script whose comment holds an apostrophe runs when it writes nothing under an audit folder (#4388)", () => {
    const say = `say() { printf '==> %s\\n' "$*"; }`;
    const scripts = mkdtempSync(join(tmpdir(), "t349-"));
    const script = (name: string, lines: string[]): string => {
      const path = join(scripts, `${name}.sh`);
      writeFileSync(path, ["#!/bin/sh", ...lines, ""].join("\n"));
      return `sh ${path.replaceAll("\\", "/")}`;
    };
    try {
      for (const command of [
        script("a-quotes", ["# Shows the project's records.", say, `say "Listing records (the project's)"`, "ls aidlc/spaces/"]),
        script("a-no-comment", ["# Shows the records.", say, `say "Listing records (the project's)"`, "ls aidlc/spaces/"]),
        script("a-no-parens", ["# Shows the project's records.", say, `say "Listing records, the project's"`, "ls aidlc/spaces/"]),
      ]) {
        expect(bash(command), command).toBeNull();
      }
      const c = script("c-writes-audit", [`echo '- note' >> ${SHARD}`]);
      expect(bash(c)).toBe("audit");
    } finally {
      rmSync(scripts, { recursive: true, force: true });
    }
    const listing = `${say}\nsay "Listing (the project's)"\nls aidlc/spaces/`;
    for (const command of [
      `( # the project's\n${listing}\n)`,
      `n=$(\n  # the project's\n  ls aidlc/spaces/ | wc -l\n)\n${listing}`,
      `cat <<'EOF' # the project's\nbody\nEOF\n${listing}`,
      `cat <<'EOF'\nbody\nEOF\n# the project's\n${listing}`,
      `cat <<EOF\n# the project's\nEOF\n${listing}`,
      `echo it\\'s # the project's\n${listing}`,
      "n=`\n# the project's\nls aidlc/spaces/`\n" + listing,
    ]) {
      expect(bash(command), command).toBeNull();
    }
  });

  test("a # the shell reads as a word still counts, and a comment hides no write after it", () => {
    for (const command of [
      `echo "# it's" >> ${SHARD}`,
      `echo a#b >> ${SHARD}`,
      `x=ab; echo \${#x} >> ${SHARD}`,
      `echo x >> ${AUDIT}/a\\ #b`,
      `echo x >> $(echo ${AUDIT})#b`,
      `echo x >> ${AUDIT}/a\\\n#b`,
      `# it's\necho x >> ${SHARD}`,
      `echo hi ># it's\necho x >> ${SHARD}`,
      `( # it's\necho x >> ${SHARD}\n)`,
      `cat <<'EOF' # it's\nbody\nEOF\necho x >> ${SHARD}`,
      `cat <(echo)#x; echo x >> ${SHARD}`,
      `echo >(cat)#x; echo x >> ${SHARD}`,
      `arr=(a b)#c; echo x >> ${SHARD}`,
      `(true)# it's\necho x >> ${SHARD}`,
      `case a in a)# it's\necho x >> ${SHARD};; esac`,
      `<# note #> echo x > ${SHARD}`,
    ]) {
      expect(bash(command), command).toBe("audit");
    }
  });

  test("a # the shell keeps in a word hides no write after it on the same line", () => {
    for (const command of [
      `line='a # b'; v=\${line%% #*}; echo x >> ${SHARD}`,
      `echo \${x:- #}; echo x >> ${SHARD}`,
      `echo \${x:-a #b}; echo x >> ${SHARD}`,
      `v=\${line#* #}; echo x >> ${SHARD}`,
      `true\r# ; echo x >> ${SHARD}`,
      `true\u00a0# ; echo x >> ${SHARD}`,
      `[[ x =~ (a)#b ]]; echo x >> ${SHARD}`,
      `[[ $line =~ ( |^)# ]]; echo x >> ${SHARD}`,
      `! [[ x =~ (a)#b ]]; echo x >> ${SHARD}`,
      `true && [[ x =~ (a)#b ]]; echo x >> ${SHARD}`,
      `if [[ x =~ (a)#b ]]; then :; fi; echo x >> ${SHARD}`,
    ]) {
      expect(bash(command), command).toBe("audit");
    }
  });

  test("a ${ or [[ the shell reads as a plain word does not hide a comment", () => {
    for (const command of [
      `echo \\\${x # it's\necho x >> ${SHARD}`,
      `echo $\${x # it's\necho x >> ${SHARD}`,
      `echo [[ x\n(# it's\ntrue)\necho x >> ${SHARD}`,
    ]) {
      expect(bash(command), command).toBe("audit");
    }
  });

  test("a comment ends at its own line: a trailing backslash or a continuation before it hides no write", () => {
    for (const command of [
      `# copy to C:\\out\\\necho x >> ${SHARD}`,
      `echo hi # path C:\\tmp\\\necho x >> ${SHARD}`,
    ]) {
      expect(bash(command), command).toBe("audit");
    }
    const scripts = mkdtempSync(join(tmpdir(), "t349-"));
    try {
      const path = join(scripts, "continued.sh");
      writeFileSync(path, `#!/bin/sh\necho start \\\n# it's a note\necho x >> ${SHARD}\n`);
      expect(bash(`sh ${path.replaceAll("\\", "/")}`)).toBe("audit");
    } finally {
      rmSync(scripts, { recursive: true, force: true });
    }
  });

  test("a comment inside a substitution on a heredoc's line does not end that line", () => {
    const loop = "for F in $(ls aidlc/spaces/*/intents/*/audit/*.md); do\ncat <<EOF `: #no args` >> \"$F\"\n- row\nEOF\ndone";
    expect(bash(loop)).toBe("audit");
    const piped = `cat <<EOF \`: #x\` | sh\necho y >> ${SHARD}\nEOF`;
    expect(bash(piped)).toBe("audit");
  });

  test("a quoted > in a comment is not read as a write", () => {
    for (const command of [
      `# echo "==> $1"\nls aidlc/spaces/`,
      `# echo "-> $name"\nls aidlc/spaces/`,
      `# log "-> \${name}"\nls aidlc/spaces/`,
      `# jq '.[] | select(.n > $min)'\nls aidlc/spaces/`,
    ]) {
      expect(bash(command), command).toBeNull();
    }
  });

  test("a number sign inside a word is not read as a comment", () => {
    for (const command of [
      `cat <<EOF#x >> ${SHARD}\n- row\nEOF#x`,
      `cat <<'EOF'#x >> ${SHARD}\n- row\nEOF#x`,
      `x=$(cat <<EOF#x\nbody\nEOF#x\necho y >> ${SHARD}\n)`,
    ]) {
      expect(bash(command), command).toBe("audit");
    }
    expect(bash("cat <<EOF#x > aidlc/.aidlc-engine/sessions/foo.json\n- row\nEOF#x")).toBe("runtime");
  });

  test("a write later on the line of a number sign is still refused", () => {
    for (const command of [
      `echo "\${x:-"a # b"}"; echo y >> ${SHARD}`,
      `echo "\${x:-"a # b"}"; echo y >> "/work/proj/my dir/${SHARD}"`,
      `ls @(#x|y); echo y >> ${SHARD}`,
      `ls (#i)*.md; echo y >> ${SHARD}`,
      `echo $(case x in a) echo;; esac)#b; echo y >> ${SHARD}`,
      `echo $(echo a # )\n)#b; echo y >> ${SHARD}`,
      `cat <(case x in a) echo;; esac)#b; echo y >> ${SHARD}`,
      `time -p [[ x =~ (a)#b ]]; echo y >> ${SHARD}`,
      `coproc [[ x =~ (a)#b ]]; echo y >> ${SHARD}`,
      `(( 1 # 2 )); echo y >> ${SHARD}`,
      `(( 1 # 2 )); echo y >> "/work/proj/my dir/${SHARD}"`,
    ]) {
      expect(bash(command), command).toBe("audit");
    }
    expect(bash("echo $(case x in a) echo;; esac)#b; echo y >> aidlc/.aidlc-engine/sessions/foo.json")).toBe("runtime");
    expect(bash(`cat <<EOF "\${x:-"a # b"}" > aidlc/.aidlc-engine/sessions/foo.json\nbody\nEOF`)).toBe("runtime");
  });

  test("an unrelated directory named intents is not the AIDLC workspace", () => {
    for (const command of [`echo x > "$TMPFILE"`, `printf x >> build/*.log`]) {
      expect(bash(command, "/work/intents/project"), command).toBeNull();
      expect(bash(command, "/work/proj/src/intents"), command).toBeNull();
    }
  });

  test("an unresolvable write that names no audit directory keeps the shared policy", () => {
    for (const command of [
      `echo x >> $OUT/notes.md`,
      `cd src && echo x >> notes.md`,
      `cd src && echo x >> "${CWD}/src/audit.md"`,
      // A project's own audit directory is not the AIDLC audit trail.
      `cd src && echo x >> audit/notes.md`,
      `P=src/audit/notes.md; echo x >> $P`,
      // An undecided target outside the AIDLC workspace keeps the shared policy.
      `echo x > "$TMPFILE"`,
      `printf x >> "$(mktemp)"`,
      `bun .claude/tools/aidlc.ts engine orchestrate next > "$OUT"`,
      `echo x >> build/*.log`,
    ]) {
      expect(bash(command), command).toBeNull();
    }
  });
});

describe("t349 audit trail guard: the hooks refuse with the owning routes named", () => {
  let project = "";
  let shard = "";

  beforeAll(() => {
    project = createTestProject();
    seedAuditFile(project);
    shard = seededAuditShard(project);
  });

  afterAll(() => {
    cleanupTestProject(project);
  });

  test("the refusal is one sentence that names the engine routes", () => {
    expect(AUDIT_TRAIL_REFUSAL).toContain("engine log decision");
    expect(AUDIT_TRAIL_REFUSAL).toContain("engine log answer");
    expect(AUDIT_TRAIL_REFUSAL).toContain("engine audit append-raw");
    expect(AUDIT_TRAIL_REFUSAL).toContain("engine orchestrate report");
    expect(AUDIT_TRAIL_REFUSAL.trim().split(/(?<=[.!?])\s+/)).toHaveLength(1);
    expect(AUDIT_TRAIL_REFUSAL).not.toBe(RUNTIME_INTEGRITY_REFUSAL);
  });

  test("the state-transition guard refuses direct and shell writes to the seeded shard on both hooks", () => {
    const before = readFileSync(shard, "utf-8");
    for (const hook of [STATE_TRANSITION_GUARD, PLAN_APPROVAL_GUARD]) {
      for (const payload of [
        { tool_name: "Write", tool_input: { file_path: shard, content: "## Forged\n" } },
        { tool_name: "Edit", tool_input: { file_path: shard, old_string: "AI-DLC", new_string: "x" } },
        { tool_name: "Write", tool_input: { file_path: join(seededAuditDir(project), "$(cat .aidlc-clone-id).md"), content: "x" } },
        { tool_name: "Bash", tool_input: { command: `echo '## Forged' >> "${shard}"` } },
        { tool_name: "Bash", tool_input: { command: `cat >> "${shard}" <<'EOF'\n## Forged\nEOF` } },
        { tool_name: "Bash", tool_input: { command: `mv "${shard}" "${shard}.bak"` } },
      ]) {
        const r = runHook(hook, payload, project);
        expect(r.status, `${hook} ${JSON.stringify(payload)}`).toBe(2);
        expect(r.stderr, `${hook} ${JSON.stringify(payload)}`).toContain(AUDIT_TRAIL_REFUSAL);
        expect(r.stderr).not.toContain("AIDLC runtime records and hooks belong to the harness");
      }
    }
    expect(readFileSync(shard, "utf-8")).toBe(before);
    expect(readdirSync(seededAuditDir(project))).toEqual([basename(shard)]);
  });

  test("a cd into the record cannot forge a HUMAN_TURN row in its shard", () => {
    const before = readFileSync(shard, "utf-8");
    const record = seededRecordDir(project);
    const forged = `cd "${record}" && printf '\\n## Human Turn\\n**Event**: HUMAN_TURN\\n' >> "audit/${basename(shard)}"`;
    for (const hook of [STATE_TRANSITION_GUARD, PLAN_APPROVAL_GUARD]) {
      const r = runHook(hook, { tool_name: "Bash", tool_input: { command: forged } }, project);
      expect(r.status, hook).toBe(2);
      expect(r.stderr, hook).toContain(AUDIT_TRAIL_REFUSAL);
    }
    expect(readFileSync(shard, "utf-8")).toBe(before);
    expect(before).not.toContain("**Event**: HUMAN_TURN");
  });

  test("reads and ordinary record writes pass through the state-transition guard", () => {
    for (const payload of [
      { tool_name: "Read", tool_input: { file_path: shard } },
      { tool_name: "Bash", tool_input: { command: `cat "${shard}"` } },
      { tool_name: "Bash", tool_input: { command: `grep -c STAGE_STARTED "${shard}"` } },
      { tool_name: "Write", tool_input: { file_path: join(seededRecordDir(project), "inception", "feasibility", "feasibility.md"), content: "# ok\n" } },
      { tool_name: "Bash", tool_input: { command: `bun .claude/tools/aidlc-log.ts decision --stage feasibility --decision "How would you like to answer the questions?" --options "Guide me,I'll edit the file,Chat"` } },
    ]) {
      const r = runHook(STATE_TRANSITION_GUARD, payload, project);
      expect(r.status, JSON.stringify(payload)).toBe(0);
      expect(r.stderr, JSON.stringify(payload)).toBe("");
    }
    expect(statSync(shard).isFile()).toBe(true);
  });
});

describe("t349 audit trail prose: the manual-write instructions stay gone", () => {
  const read = (...parts: string[]): string => readFileSync(join(REPO_ROOT, ...parts), "utf-8");
  const protocol = read("core", "aidlc-common", "protocols", "stage-protocol.md");

  test("the stage protocol no longer directs a hand-written audit entry", () => {
    for (const phrase of [
      "cat >>",
      "Question interaction log format",
      "Audit log format for conversation events",
      "Specialized audit log formats",
      "#### Error log format",
      "#### Recovery log format",
      "#### Change Request log format",
      "ALWAYS append to this clone's audit shard",
      "If this clone's audit shard does not exist, create it",
      "create a backup (`<record>/audit/",
      "For manual audit entries",
      "Each batch entry requires its own `date -u` Bash call",
      "Log the user's mode choice to `<record>/audit/",
      "Log each batch to `<record>/audit/",
      "log the decision in `<record>/audit/",
      "# AI-DLC Audit Log",
      "[ISO timestamp from Bash]",
    ]) {
      expect(protocol, phrase).not.toContain(phrase);
    }
  });

  test("the stage protocol names the tool-owned routes in their place", () => {
    expect(protocol).toContain("### Audit trail rules");
    expect(protocol).toContain("{{INVOKE}} engine log decision");
    expect(protocol).toContain("{{INVOKE}} engine log answer");
    expect(protocol).toContain("{{INVOKE}} engine audit append-raw '<heading>' '<body>'");
    expect(protocol).toContain('--result approved --user-input "Accept as-is"');
    expect(protocol).toContain("Never write the audit shard yourself");
    expect(protocol).toContain("{{INVOKE}} engine log answers --stage <slug>");
    expect(protocol).toContain("{{INVOKE}} engine audit history");
    expect(protocol).toContain('- `ERROR_LOGGED` is owned by `aidlc-lib.ts emitError` for non-zero tool exits and by `aidlc-continue-workflow.ts` for the first delivery of a distinct engine error directive. `RECOVERY_COMPLETED` is owned by `aidlc-state.ts acknowledge-compaction`. Do not hand-write either event via `aidlc-audit.ts append`; use the owning tool or hook. Canonical state transitions go through the state/log/bolt tools (see "Silent bookkeeping writes" in section 4).');
  });

  test("the protocol modules and shared knowledge route their notes through the tools", () => {
    const recovery = read("core", "aidlc-common", "protocols", "stage-protocol-recovery.md");
    const ensemble = read("core", "aidlc-common", "protocols", "stage-protocol-ensemble.md");
    const governance = read("core", "aidlc-common", "protocols", "stage-protocol-governance.md");
    const auditFormat = read("core", "knowledge", "aidlc-shared", "audit-format.md");
    for (const [text, phrase] of [
      [recovery, "log in `<record>/audit/"],
      [recovery, "Log the resolution in `<record>/audit/"],
      [recovery, "Document the change in `<record>/audit/"],
      [ensemble, "using the Error log format"],
      [governance, "Log a `PHASE_VERIFIED` event to"],
      [auditFormat, "Generate fresh timestamp for EACH entry via"],
      [auditFormat, "### Error Format"],
      [auditFormat, "### Recovery Format"],
    ] as const) {
      expect(text, phrase).not.toContain(phrase);
    }
    expect(recovery.match(/engine audit append-raw/g)?.length).toBe(3);
    expect(recovery).toContain("{{INVOKE}} engine audit history");
    expect(ensemble).toContain("engine audit append-raw");
    expect(governance).toContain("emitted by the engine");
    expect(auditFormat).toContain("### Free-form note format (`append-raw`)");
  });

  test("no shipped prose tells an agent to append to a shard with the shell or to create one", () => {
    const roots = [
      ["core", "aidlc-common"],
      ["core", "knowledge"],
      ["core", "agents"],
      ["core", "memory"],
      ["core", "skills"],
      ["core", "templates"],
    ].map((parts) => join(REPO_ROOT, ...parts));
    for (const name of readdirSync(join(REPO_ROOT, "harness"))) {
      roots.push(join(REPO_ROOT, "harness", name, "skills"));
    }
    const offenders: string[] = [];
    const walk = (dir: string): void => {
      let entries: string[];
      try {
        entries = readdirSync(dir);
      } catch {
        return;
      }
      for (const entry of entries) {
        const path = join(dir, entry);
        if (statSync(path).isDirectory()) {
          walk(path);
          continue;
        }
        if (!/\.(?:md|mdc)$/.test(entry)) continue;
        const text = readFileSync(path, "utf-8");
        for (const phrase of [
          "cat >>",
          "audit shard does not exist",
          "# AI-DLC Audit Log",
          "using the Error log format",
          "Question interaction log format",
          // "Append <EVENT> event to `<record>/audit/...`" told the conductor to write a shard.
          "event to `<record>/audit/",
          "read every `<record>/audit/*.md`",
          "glob `<record>/audit/*.md`",
          "glob `audit/*.md`",
          "## [Event Heading]",
          "**Timestamp**: [stamped by the tool]",
        ]) {
          if (text.includes(phrase)) offenders.push(`${path}: ${phrase}`);
        }
      }
    };
    for (const root of roots) walk(root);
    expect(offenders).toEqual([]);
  });
});
