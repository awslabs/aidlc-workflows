// covers: subcommand:aidlc-utility:doctor
// covers: file:aidlc-doctor-bundle
//
// t243 - the `/aidlc --doctor --export` redacted diagnostic exporter (issue
// #575). The flag is `--export`, the relocation flag is `--output <dir>`, and
// the produced artifacts are named `aidlc-diagnostic-report-<ts>-<hash>` (dir)
// + `.tar.gz`. Four mechanisms in one file:
//
//   1. PURE-HELPER unit assertions import the projected module directly
//      (dist/claude/.claude/tools/aidlc-doctor-bundle.ts — the same dist path
//      t204 imports aidlc-lib from) and exercise redactString /
//      reconstructTimeline / isRecoveryBypass / adaptLegacyResult in-process.
//
//   2. END-TO-END + SECRET-CANARY assertions SPAWN the real tool the way t204 /
//      t83 do (process.execPath running aidlc-utility.ts) with
//      `doctor --export --project-dir <p> --output <p>/out`, then walk the
//      produced report directory AND extract the .tar.gz to prove that no secret
//      canary — an AWS key, a password= assignment, a foreign home path, or the
//      raw intent slug — survives into ANY emitted file. The canary test is the
//      load-bearing safety contract: the report's entire reason to exist is that
//      it is safe to hand a maintainer.
//
//   3. ROUTING assertions spawn the REAL orchestrator
//      (aidlc-orchestrate.ts next --doctor --export --output <dir>) and inspect
//      the emitted directive JSON, proving parseNextFlags carries the
//      allowlisted export args through the engine into the named command — the
//      export surface reaches the tool through the real `/aidlc` path, not only
//      a direct invocation. A Kiro-parity assertion imports classifyTerminalCommand
//      so the verb-intercept seam and the engine agree on the same allowlist.
//
//   4. SAFETY-HARDENING canaries: a symlinked input (runtime-graph.json
//      → a secret file) must be refused, not followed; and a CUSTOM (non-core)
//      stage slug must be hashed to `<id:...>` in the report, never emitted raw.
//
// Fixture discipline mirrors t83: createTestProject() (no .claude copy — the
// shipped stage graph is simply absent, exactly as t83/t204 run), a per-test
// fresh project torn down in afterEach, audit seeded into a *.md shard the
// doctor globs via readAllAuditShards. The custom-slug test additionally copies
// the shipped .claude tree so the shipped stage graph is present and the custom
// slug is genuinely NOT a core slug.

import {
  NATIVE_FIXTURE_SETUP_TIMEOUT_MS,
  NATIVE_STARTUP_TIMEOUT_MS,
  remainingOperationTimeoutMs,
} from "../harness/test-budget.ts";
import { afterEach, describe, expect, test, setDefaultTimeout } from "bun:test";
import { spawnSync } from "node:child_process";
import { gunzipSync } from "node:zlib";
import { homedir } from "node:os";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  AIDLC_SRC,
  REPO_ROOT,
  cleanupTestProject,
  createTestProject,
  seededRecordDir,
} from "../harness/fixtures.ts";
import { withCopyLaunchOptions } from "../harness/copy-launch.ts";
import {
  adaptLegacyResult,
  isRecoveryBypass,
  mergeFindings,
  newRedactionContext,
  reconstructTimeline,
  redactString,
  runDiagnosis,
  shortHash,
  UNKNOWN,
} from "../../dist/claude/.claude/tools/aidlc-doctor-bundle.ts";
import type {
  DiagnosisInput,
  GraphStageLite,
} from "../../dist/claude/.claude/tools/aidlc-doctor-bundle.ts";
import { classifyTerminalCommand } from "../../dist/claude/.claude/tools/aidlc-lib.ts";
import { readTarGz } from "../../dist/claude/.claude/tools/aidlc-archive.ts";
import { aidlcToolInvocation } from "../../dist/claude/.claude/tools/aidlc-runtime-paths.ts";

setDefaultTimeout(NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

const BUN = process.execPath;
const UTIL = join(AIDLC_SRC, "tools", "aidlc-utility.ts");
const ORCH = join(AIDLC_SRC, "tools", "aidlc-orchestrate.ts");
const CORE_DOCTOR = join(REPO_ROOT, "core", "tools", "aidlc-doctor.ts");

// Secret canaries — none of these may appear anywhere in the emitted report.
const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";
const PASSWORD_SECRET = "supersecret123";
const HOME_PATH = "/Users/secretuser/DEV/proj";
const INTENT_SLUG = "build-auth-a1b2c3d4"; // the record-dir name → hashed

const created: string[] = [];
afterEach(() => {
  while (created.length) cleanupTestProject(created.pop());
});

function freshProject(): string {
  const proj = createTestProject();
  created.push(proj);
  return proj;
}

/**
 * Replace the default seeded intent with a record dir NAMED `build-auth-a1b2c3d4`
 * (so the intent slug the report hashes is our canary), seed it with a state file
 * carrying secret canaries in allowlisted fields (→ redacted) and non-allowlisted
 * fields (→ dropped) plus a `[?]` feasibility checkbox, and an audit shard whose
 * feasibility stage sits at STAGE_AWAITING_APPROVAL with no GATE_APPROVED (→ the
 * gate-unresolved diagnosis). Free-text audit fields carry the same canaries to
 * prove the field allowlist drops them.
 */
function seedCanaryIntent(proj: string): void {
  const intentsDir = join(proj, "aidlc", "spaces", "default", "intents");
  const recDir = join(intentsDir, INTENT_SLUG);
  mkdirSync(join(recDir, "audit"), { recursive: true });
  writeFileSync(join(intentsDir, "active-intent"), `${INTENT_SLUG}\n`, "utf-8");

  const state = [
    "# AI-DLC State Tracking",
    "",
    "## Project Information",
    // NON-allowlisted → dropped entirely (the foreign home path never emits).
    `- **Project Root**: ${HOME_PATH}`,
    // Allowlisted → extracted, then redacted.
    "- **Status**: InProgress",
    `- **Scope**: password=${PASSWORD_SECRET}`,
    `- **Active Agent**: ${AWS_KEY}`,
    // The raw slug in an allowlisted field: forces it through emission so the
    // intent-id hashing must fire (a redaction miss would leak it here).
    `- **Next Stage**: ${INTENT_SLUG}`,
    "- **State Version**: 8",
    "",
    "## Stage Progress",
    "### IDEATION PHASE",
    "- [?] feasibility — EXECUTE",
    "",
  ].join("\n");
  writeFileSync(join(recDir, "aidlc-state.md"), state, "utf-8");

  const audit = [
    "## Stage Started",
    "**Timestamp**: 2026-05-19T10:00:00Z",
    "**Event**: STAGE_STARTED",
    "**Stage**: feasibility",
    "",
    "## Stage Awaiting Approval",
    "**Timestamp**: 2026-05-19T11:00:00Z",
    "**Event**: STAGE_AWAITING_APPROVAL",
    "**Stage**: feasibility",
    "",
    // A non-allowlisted event with canaries in free-text fields — dropped whole.
    "## Subagent Completed",
    "**Timestamp**: 2026-05-19T09:00:00Z",
    "**Event**: SUBAGENT_COMPLETED",
    `**Details**: used ${AWS_KEY} with password=${PASSWORD_SECRET} under ${HOME_PATH}`,
    `**Message**: ${INTENT_SLUG}`,
    "",
  ].join("\n");
  writeFileSync(join(recDir, "audit", "seed.md"), audit, "utf-8");
}

interface ExportRun {
  status: number;
  out: string;
  outDir: string;
  bundleDir: string | null;
  archivePath: string | null;
}

function runExport(proj: string, tool: string = UTIL, env: Record<string, string> = {}): ExportRun {
  const outDir = join(proj, "out");
  const res = spawnSync(
    BUN,
    [tool, "doctor", "--export", "--project-dir", proj, "--output", outDir],
    { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: { ...process.env, ...env } },
  );
  let bundleDir: string | null = null;
  let archivePath: string | null = null;
  try {
    for (const e of readdirSync(outDir, { withFileTypes: true })) {
      if (e.isDirectory() && e.name.startsWith("aidlc-diagnostic-report-")) {
        bundleDir = join(outDir, e.name);
      } else if (e.isFile() && e.name.endsWith(".tar.gz")) {
        archivePath = join(outDir, e.name);
      }
    }
  } catch {
    /* outDir missing → export failed; leave nulls for the test to surface */
  }
  return {
    status: res.status ?? -1,
    out: `${res.stdout ?? ""}${res.stderr ?? ""}`,
    outDir,
    bundleDir,
    archivePath,
  };
}

/** Every file member of the export archive, as one text. */
function archiveText(archivePath: string): string {
  return readTarGz(archivePath)
    .filter((e) => e.type === "file")
    .map((e) => e.data.toString("utf-8"))
    .join("\n");
}

/** Every regular file under a directory tree (absolute paths). */
function walkFiles(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...walkFiles(p));
    else if (e.isFile()) out.push(p);
  }
  return out;
}

describe("t243 doctor --export diagnostic exporter (#575)", () => {
  test("1: SECRET CANARY — no secret survives into any report file or the archive", () => {
    const proj = freshProject();
    seedCanaryIntent(proj);
    const { bundleDir, archivePath, out } = runExport(proj);
    expect(bundleDir).not.toBeNull();

    const canaries = [AWS_KEY, PASSWORD_SECRET, `password=${PASSWORD_SECRET}`, HOME_PATH, INTENT_SLUG];

    // (a) Every file on disk under the report dir is clean.
    for (const file of walkFiles(bundleDir!)) {
      const body = readFileSync(file, "utf-8");
      for (const c of canaries) {
        expect(body, `${c} leaked into ${file}`).not.toContain(c);
      }
    }

    // (b) The packaged .tar.gz is clean too (every member's bytes).
    expect(archivePath, out).not.toBeNull();
    const extracted = archiveText(archivePath!);
    for (const c of canaries) {
      expect(extracted, `${c} leaked into the archive`).not.toContain(c);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("2: report dir contains report.md, report.json, manifest.json, evidence/normalized.json", () => {
    const proj = freshProject();
    seedCanaryIntent(proj);
    const { bundleDir } = runExport(proj);
    expect(bundleDir).not.toBeNull();
    const rel = walkFiles(bundleDir!).map((f) => f.slice(bundleDir!.length + 1).replace(/\\/g, "/"));
    expect(rel).toContain("report.md");
    expect(rel).toContain("report.json");
    expect(rel).toContain("manifest.json");
    expect(rel).toContain("evidence/normalized.json");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("2b: normalized evidence includes safe space-level DocumentKB fields", () => {
    const proj = freshProject();
    seedCanaryIntent(proj);
    const spaceAudit = join(proj, "aidlc", "spaces", "default", "intents", "audit");
    mkdirSync(spaceAudit, { recursive: true });
    writeFileSync(
      join(spaceAudit, "documents.md"),
      "## Document Updated\n**Timestamp**: 2026-05-19T12:00:00Z\n" +
        "**Event**: DOCUMENT_UPDATED\n**Space**: default\n**Document**: doc-id\n" +
        "**Change**: changed\n**Digest**: abc123\n**Source**: documents/private-name.md\n",
    );
    const { bundleDir } = runExport(proj);
    expect(bundleDir).not.toBeNull();
    const normalized = JSON.parse(
      readFileSync(join(bundleDir!, "evidence", "normalized.json"), "utf-8"),
    );
    const event = normalized.auditEvents.find(
      (row: Record<string, string>) => row.Event === "DOCUMENT_UPDATED",
    );
    expect(event).toMatchObject({
      Space: "default",
      Document: "doc-id",
      Change: "changed",
      Digest: "abc123",
    });
    expect(event.Source).toBeUndefined();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("2c: normalized evidence reads Kiro turn markers from the project aidlc dir", () => {
    const proj = freshProject();
    const aidlcDir = join(proj, "aidlc");
    mkdirSync(aidlcDir, { recursive: true });
    writeFileSync(join(aidlcDir, ".aidlc-turn-counter"), "7\n", "utf-8");
    writeFileSync(
      join(aidlcDir, ".aidlc-readonly-latch"),
      `${JSON.stringify({
        turn: 7,
        flag: "status",
        source: "read-only-flag",
        ts: Date.now(),
      })}\n`,
      "utf-8",
    );

    const { bundleDir } = runExport(proj);
    expect(bundleDir).not.toBeNull();
    const normalized = JSON.parse(
      readFileSync(join(bundleDir!, "evidence", "normalized.json"), "utf-8"),
    );
    expect(normalized.markers.turnCounter).toBe("7");
    expect(normalized.markers.readonlyLatch).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("2d: normalized evidence reads legacy hook health until the current directory exists", () => {
    const proj = freshProject();
    seedCanaryIntent(proj);
    const record = join(proj, "aidlc", "spaces", "default", "intents", INTENT_SLUG);
    const legacyHealth = join(record, ".aidlc-hooks-health");
    mkdirSync(legacyHealth, { recursive: true });
    writeFileSync(
      join(legacyHealth, "write-audit-log.last"),
      "2026-05-19T11:00:00Z\n",
      "utf-8",
    );

    const legacyRun = runExport(proj);
    expect(legacyRun.bundleDir).not.toBeNull();
    const legacyNormalized = JSON.parse(
      readFileSync(join(legacyRun.bundleDir!, "evidence", "normalized.json"), "utf-8"),
    );
    expect(legacyNormalized.hooks.heartbeats).toHaveLength(1);
    expect(legacyNormalized.hooks.heartbeats[0]).toMatchObject({
      hook: "write-audit-log",
      timestampRaw: "2026-05-19T11:00:00Z",
    });
    expect(typeof legacyNormalized.hooks.heartbeats[0].ageMs).toBe("number");

    const currentProj = freshProject();
    seedCanaryIntent(currentProj);
    const currentRecord = join(
      currentProj,
      "aidlc",
      "spaces",
      "default",
      "intents",
      INTENT_SLUG,
    );
    const currentLegacyHealth = join(currentRecord, ".aidlc-hooks-health");
    mkdirSync(currentLegacyHealth, { recursive: true });
    writeFileSync(
      join(currentLegacyHealth, "write-audit-log.last"),
      "2026-05-19T11:00:00Z\n",
      "utf-8",
    );
    const currentHealth = join(currentRecord, ".aidlc-engine", "hooks-health");
    mkdirSync(currentHealth, { recursive: true });
    writeFileSync(
      join(currentHealth, "session-start.last"),
      "2026-05-19T12:00:00Z\n",
      "utf-8",
    );

    const currentRun = runExport(currentProj);
    expect(currentRun.bundleDir).not.toBeNull();
    const currentNormalized = JSON.parse(
      readFileSync(join(currentRun.bundleDir!, "evidence", "normalized.json"), "utf-8"),
    );
    expect(currentNormalized.hooks.heartbeats).toHaveLength(1);
    expect(currentNormalized.hooks.heartbeats[0]).toMatchObject({
      hook: "session-start",
      timestampRaw: "2026-05-19T12:00:00Z",
    });
    expect(typeof currentNormalized.hooks.heartbeats[0].ageMs).toBe("number");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The seeded audit ends months ago and every hook beat with it, so the only
  // newer rows are the ones doctor itself records on this run.
  function seedIdleIntentBeats(proj: string): string {
    seedCanaryIntent(proj);
    const record = join(proj, "aidlc", "spaces", "default", "intents", INTENT_SLUG);
    const health = join(record, ".aidlc-engine", "hooks-health");
    mkdirSync(health, { recursive: true });
    writeFileSync(join(health, "write-audit-log.last"), "2026-05-19T11:00:00Z\n", "utf-8");
    writeFileSync(join(health, "session-start.last"), "2026-05-19T10:30:00Z\n", "utf-8");
    return record;
  }

  function frozenFindings(bundleDir: string): Array<{ id: string; summary: string; remedy: string; evidence: { hook: string } }> {
    const report = JSON.parse(readFileSync(join(bundleDir, "report.json"), "utf-8"));
    return report.findings.filter((f: { id: string }) => f.id === "hook-heartbeat-frozen");
  }

  test("2e: doctor's own audit rows do not make an idle intent's hooks read frozen", () => {
    const proj = freshProject();
    const record = seedIdleIntentBeats(proj);
    const { bundleDir, out } = runExport(proj);
    expect(bundleDir, out).not.toBeNull();
    const audit = readdirSync(join(record, "audit"))
      .map((f) => readFileSync(join(record, "audit", f), "utf-8"))
      .join("\n");
    expect(audit).toContain("**Event**: HEALTH_CHECKED");
    expect(frozenFindings(bundleDir!)).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("2f: a hook still reads frozen when work was recorded more than a day after it last fired", () => {
    const proj = freshProject();
    const record = seedIdleIntentBeats(proj);
    writeFileSync(
      join(record, "audit", "later.md"),
      "## Stage Started\n**Timestamp**: 2026-05-21T11:00:00Z\n" +
        "**Event**: STAGE_STARTED\n**Stage**: requirements-analysis\n",
      "utf-8",
    );
    const { bundleDir, out } = runExport(proj);
    expect(bundleDir, out).not.toBeNull();
    const frozen = frozenFindings(bundleDir!);
    expect(frozen.map((f) => f.evidence.hook).sort()).toEqual(["session-start", "write-audit-log"]);
    const auditHook = frozen.find((f) => f.evidence.hook === "write-audit-log")!;
    expect(auditHook.summary).toBe('Hook "write-audit-log" has not fired in over 48h.');
    expect(auditHook.remedy).toContain("expected on an intent nobody is working on");
    expect(auditHook.remedy).toContain("recorded more than a day after this hook last fired");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("2g: opening a chat to run doctor does not make an idle intent's hooks read frozen", () => {
    const proj = freshProject();
    const record = seedIdleIntentBeats(proj);
    // What a fresh chat records before doctor runs: its session start and the
    // person's prompt, both dated now.
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
    writeFileSync(
      join(record, "audit", "chat.md"),
      `## Session Start\n**Timestamp**: ${now}\n**Event**: SESSION_STARTED\n**Source**: startup\n\n` +
        `## Human Turn\n**Timestamp**: ${now}\n**Event**: HUMAN_TURN\n`,
      "utf-8",
    );
    const { bundleDir, out } = runExport(proj);
    expect(bundleDir, out).not.toBeNull();
    expect(frozenFindings(bundleDir!)).toEqual([]);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // validate-state beats only before a compaction on Claude Code; the audit
  // hook beats on every call.
  test("2j: a hook that fires only at compaction does not read frozen while another hook beat within the day before the latest work", () => {
    const proj = freshProject();
    const record = seedIdleIntentBeats(proj);
    const health = join(record, ".aidlc-engine", "hooks-health");
    writeFileSync(join(health, "write-audit-log.last"), "2026-05-21T10:59:00Z\n", "utf-8");
    writeFileSync(join(health, "validate-state.last"), "2026-05-19T11:00:00Z\n", "utf-8");
    writeFileSync(
      join(record, "audit", "later.md"),
      "## Stage Started\n**Timestamp**: 2026-05-21T11:00:00Z\n" +
        "**Event**: STAGE_STARTED\n**Stage**: requirements-analysis\n",
      "utf-8",
    );
    const { bundleDir, out } = runExport(proj);
    expect(bundleDir, out).not.toBeNull();
    expect(frozenFindings(bundleDir!)).toEqual([]);
    expect(out).not.toContain("hook-heartbeat-frozen");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("2h: the evidence shows autonomy, walk order, jumps and each Unit's progress, with Unit names hashed", () => {
    const proj = freshProject();
    // The shipped graph keeps core stage slugs readable, as in test 11.
    cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
    const recDir = seededRecordDir(proj);
    mkdirSync(join(recDir, "audit"), { recursive: true });
    const UNIT = "ledger-sync";
    const DOTTED_UNIT = "pay.v2"; // a legacy name the token scan cannot see whole
    const WORDS = "carry on with the ledger please"; // the person's words: never emitted
    writeFileSync(
      join(recDir, "aidlc-state.md"),
      [
        "# AI-DLC State Tracking",
        "",
        "## Project Information",
        "- **Status**: Running",
        "- **Current Stage**: functional-design",
        "- **Construction Autonomy Mode**: autonomous",
        "- **Construction Iteration**: unit-major",
        `- **Active Unit**: ${UNIT}`,
        "- **State Version**: 8",
        "",
      ].join("\n"),
      "utf-8",
    );
    const block = (fields: Record<string, string>): string =>
      `${Object.entries(fields).map(([k, v]) => `**${k}**: ${v}`).join("\n")}\n`;
    writeFileSync(
      join(recDir, "audit", "seed.md"),
      [
        block({ Timestamp: "2026-05-19T10:00:00Z", Event: "AUTONOMY_MODE_SET", Mode: "autonomous", "Message Id": "m0000001" }),
        block({
          Timestamp: "2026-05-19T10:01:00Z", Event: "CONSTRUCTION_POLICY_SET", Field: "Construction Iteration",
          Value: "unit-major", "Previous Value": "stage-major", "Person Reply": WORDS, "Message Id": "m0000002",
        }),
        block({ Timestamp: "2026-05-19T10:02:00Z", Event: "UNIT_STARTED", Stage: "functional-design", Unit: UNIT, "Run floor": "STAGE_STARTED:2026-05-19T10:00:00Z#1" }),
        block({ Timestamp: "2026-05-19T10:03:00Z", Event: "UNIT_COMPLETED", Stage: "functional-design", Unit: UNIT, "Run floor": "STAGE_STARTED:2026-05-19T10:00:00Z#1" }),
        block({ Timestamp: "2026-05-19T10:04:00Z", Event: "UNIT_PAUSED", Stage: "functional-design", Unit: DOTTED_UNIT, Reason: WORDS }),
        block({ Timestamp: "2026-05-19T10:05:00Z", Event: "GATE_APPROVED", Stage: "functional-design", Unit: UNIT }),
        block({
          Timestamp: "2026-05-19T10:06:00Z", Event: "STAGE_JUMPED", Direction: "FORWARD", Source: "functional-design",
          Target: "build-and-test", Scope: "classic", Details: `FORWARD jump ${WORDS}`,
        }),
        block({
          Timestamp: "2026-05-19T10:06:00Z", Event: "STAGE_SKIPPED", Stage: "nfr-requirements",
          Reason: `Skipped by jump ${WORDS}`, "Skip Kind": "jump",
        }),
      ].join("\n"),
      "utf-8",
    );

    const { bundleDir, out } = runExport(proj);
    expect(bundleDir, out).not.toBeNull();
    const normalized = JSON.parse(readFileSync(join(bundleDir!, "evidence", "normalized.json"), "utf-8"));
    const unitId = `<id:${shortHash(UNIT)}>`;
    const dottedId = `<id:${shortHash(DOTTED_UNIT)}>`;
    expect(normalized.state).toMatchObject({
      "Construction Autonomy Mode": "autonomous",
      "Construction Iteration": "unit-major",
      "Active Unit": unitId,
    });
    const rows = (event: string): Array<Record<string, string>> =>
      normalized.auditEvents.filter((row: Record<string, string>) => row.Event === event);
    expect(rows("AUTONOMY_MODE_SET")).toEqual([{ Event: "AUTONOMY_MODE_SET", Timestamp: "2026-05-19T10:00:00Z", Mode: "autonomous" }]);
    expect(rows("CONSTRUCTION_POLICY_SET")).toEqual([{
      Event: "CONSTRUCTION_POLICY_SET", Timestamp: "2026-05-19T10:01:00Z",
      Field: "Construction Iteration", Value: "unit-major", "Previous Value": "stage-major",
    }]);
    expect(rows("UNIT_STARTED")).toEqual([{ Event: "UNIT_STARTED", Timestamp: "2026-05-19T10:02:00Z", Stage: "functional-design", Unit: unitId }]);
    expect(rows("UNIT_COMPLETED")).toEqual([{ Event: "UNIT_COMPLETED", Timestamp: "2026-05-19T10:03:00Z", Stage: "functional-design", Unit: unitId }]);
    expect(rows("UNIT_PAUSED")).toEqual([{ Event: "UNIT_PAUSED", Timestamp: "2026-05-19T10:04:00Z", Stage: "functional-design", Unit: dottedId }]);
    expect(rows("GATE_APPROVED")).toEqual([{ Event: "GATE_APPROVED", Timestamp: "2026-05-19T10:05:00Z", Stage: "functional-design", Unit: unitId }]);
    expect(rows("STAGE_JUMPED")).toEqual([{
      Event: "STAGE_JUMPED", Timestamp: "2026-05-19T10:06:00Z",
      Direction: "FORWARD", Source: "functional-design", Target: "build-and-test",
    }]);
    expect(rows("STAGE_SKIPPED")).toEqual([{ Event: "STAGE_SKIPPED", Timestamp: "2026-05-19T10:06:00Z", Stage: "nfr-requirements", "Skip Kind": "jump" }]);
    // The Unit names and the person's words leave nothing in any file.
    for (const file of walkFiles(bundleDir!)) {
      const body = readFileSync(file, "utf-8");
      for (const raw of [UNIT, DOTTED_UNIT, WORDS]) expect(body, `${raw} leaked into ${file}`).not.toContain(raw);
    }
    const manifest = JSON.parse(readFileSync(join(bundleDir!, "manifest.json"), "utf-8"));
    expect(manifest.redactionsApplied).toContain("unit-name");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("2i: a paused Unit's reason and next action stay on the machine", () => {
    const proj = freshProject();
    const recDir = seededRecordDir(proj);
    const REASON = "waiting for the vendor contract terms";
    const NEXT = "ask the finance lead for sign-off";
    writeFileSync(
      join(recDir, "aidlc-state.md"),
      [
        "# AI-DLC State Tracking",
        "",
        "## Runtime State",
        "- **Status**: Running",
        "- **Unit Stage**: functional-design",
        "- **Unit State**: paused",
        `- **Unit Pause Reason**: ${REASON}`,
        `- **Unit Next Action**: ${NEXT}`,
        "- **State Version**: 8",
        "",
      ].join("\n"),
      "utf-8",
    );
    const { bundleDir, out } = runExport(proj);
    expect(bundleDir, out).not.toBeNull();
    const normalized = JSON.parse(readFileSync(join(bundleDir!, "evidence", "normalized.json"), "utf-8"));
    // That a Unit is paused, and where, still leaves; the agent's words for why do not.
    expect(normalized.state).toMatchObject({ "Unit Stage": "functional-design", "Unit State": "paused" });
    expect(Object.keys(normalized.state)).not.toContain("Unit Pause Reason");
    expect(Object.keys(normalized.state)).not.toContain("Unit Next Action");
    for (const file of walkFiles(bundleDir!)) {
      const body = readFileSync(file, "utf-8");
      for (const raw of [REASON, NEXT]) expect(body, `${raw} leaked into ${file}`).not.toContain(raw);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // A gate waiting for the person is healthy waiting, as the live report's
  // "Approval gate pending" row says: the report keeps it, at info.
  test("3: report.json exposes findings + timeline.stages and the waiting gate at info", () => {
    const proj = freshProject();
    seedCanaryIntent(proj);
    const { bundleDir } = runExport(proj);
    expect(bundleDir).not.toBeNull();
    const report = JSON.parse(readFileSync(join(bundleDir!, "report.json"), "utf-8"));
    expect(Array.isArray(report.findings)).toBe(true);
    expect(Array.isArray(report.timeline.stages)).toBe(true);
    const gate = report.findings.find((f: { id: string }) => f.id === "gate-unresolved");
    expect(gate).toBeDefined();
    expect(gate.severity).toBe("info");
    expect(report.timeline.stages.find((s: { gate: string }) => s.gate === "unresolved")).toBeDefined();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("3c: a stage waiting at its gate is no warning in the live report or the export's printed findings", () => {
    const proj = freshProject();
    seedCanaryIntent(proj);
    const live = spawnSync(BUN, [UTIL, "doctor", "--project-dir", proj], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env: { ...process.env, NO_COLOR: "1" },
    });
    const liveOut = `${live.stdout ?? ""}${live.stderr ?? ""}`;
    expect(liveOut).toContain("AI-DLC doctor");
    expect(liveOut).not.toContain("gate-unresolved");
    expect(liveOut).not.toContain("unresolved approval gate");
    const { bundleDir, out } = runExport(proj);
    expect(bundleDir, out).not.toBeNull();
    expect(out).not.toContain("gate-unresolved");
    expect(readFileSync(join(bundleDir!, "report.md"), "utf-8")).not.toContain("gate-unresolved");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  // The remedy names the command this install's person types: $aidlc on Codex.
  test("3b: the gate remedy names the install's own entry command", () => {
    for (const [tool, entry] of [
      [UTIL, "/aidlc"],
      [join(REPO_ROOT, "dist", "codex", ".codex", "tools", "aidlc-utility.ts"), "$aidlc"],
    ] as const) {
      const proj = freshProject();
      seedCanaryIntent(proj);
      const { bundleDir, out } = runExport(proj, tool);
      expect(bundleDir, out).not.toBeNull();
      const report = JSON.parse(readFileSync(join(bundleDir!, "report.json"), "utf-8"));
      const gate = report.findings.find((f: { id: string }) => f.id === "gate-unresolved");
      expect(gate.remedy).toContain(`Resolve it with \`${entry}\``);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("4: manifest.json carries real sha256 checksums, versions, hashed intent id, excluded + files", () => {
    const proj = freshProject();
    seedCanaryIntent(proj);
    const { bundleDir } = runExport(proj);
    expect(bundleDir).not.toBeNull();
    const manifest = JSON.parse(readFileSync(join(bundleDir!, "manifest.json"), "utf-8"));
    expect(typeof manifest.bundleSchemaVersion).toBe("string");
    expect(typeof manifest.aidlcVersion).toBe("string");
    expect(typeof manifest.intentIdHash).toBe("string");
    expect(Array.isArray(manifest.excluded)).toBe(true);
    expect(manifest.excluded.join("\n")).toContain("aidlc-state.md (raw)");
    expect(Array.isArray(manifest.files)).toBe(true);
    expect(manifest.files.length).toBeGreaterThan(0);
    for (const f of manifest.files) {
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/); // real hash, never <redacted-hex>
      expect(f.sha256).not.toBe("<redacted-hex>");
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("5: redactString scrubs home, project dir, AWS key, and password= assignment", () => {
    const ctx = newRedactionContext("/tmp/my-secret-proj");
    const home = homedir();

    const redHome = redactString(`config lives at ${home}/.aidlc`, ctx);
    expect(redHome).toContain("~/.aidlc");
    expect(redHome).not.toContain(home);

    const redProj = redactString("/tmp/my-secret-proj/aidlc/state.md", ctx);
    expect(redProj).toContain("<project>");
    expect(redProj).not.toContain("/tmp/my-secret-proj");

    expect(redactString(AWS_KEY, ctx)).not.toContain(AWS_KEY);

    const redPw = redactString(`password=${PASSWORD_SECRET}`, ctx);
    expect(redPw).not.toContain(PASSWORD_SECRET);
    expect(redPw).toContain("<redacted>");
  });

  test("6: reconstructTimeline durations + gate for a complete stage, incomplete flag for a torn one", () => {
    const audit = [
      "## a started",
      "**Timestamp**: 2026-01-01T00:00:00Z",
      "**Event**: STAGE_STARTED",
      "**Stage**: stagea",
      "",
      "## a completed",
      "**Timestamp**: 2026-01-01T01:00:00Z",
      "**Event**: STAGE_COMPLETED",
      "**Stage**: stagea",
      "",
      "## a gate",
      "**Timestamp**: 2026-01-01T01:30:00Z",
      "**Event**: GATE_APPROVED",
      "**Stage**: stagea",
      "",
      "## b started",
      "**Timestamp**: 2026-01-01T02:00:00Z",
      "**Event**: STAGE_STARTED",
      "**Stage**: stageb",
      "",
    ].join("\n");

    const tl = reconstructTimeline(audit, "");
    const a = tl.stages.find((s) => s.slug === "stagea");
    const b = tl.stages.find((s) => s.slug === "stageb");
    expect(a).toBeDefined();
    expect(b).toBeDefined();
    expect(typeof a!.durationMs).toBe("number");
    expect(a!.durationMs).toBe(60 * 60 * 1000);
    expect(a!.gate).toBe("approved");
    expect(a!.abnormal).not.toContain("incomplete");
    // Torn stage: never completed → incomplete flag + unknown completion.
    expect(b!.abnormal).toContain("incomplete");
    expect(b!.completedRaw).toBe(UNKNOWN);
    expect(b!.durationMs).toBeNull();
  });

  test("7: isRecoveryBypass flags AIDLC_DISABLE_* remedies; adaptLegacyResult maps pass/fail severity", () => {
    expect(
      isRecoveryBypass("Set AIDLC_DISABLE_REVIEWER_SCOPE_HOOK=1 to bypass the guard."),
    ).toBe(true);
    expect(isRecoveryBypass("Re-run the compile step and continue.")).toBe(false);

    const fail = adaptLegacyResult({ pass: false, label: "hooks wired", fix: "wire the hook" });
    expect(fail.severity).toBe("error");

    const ok = adaptLegacyResult({ pass: true, label: "bun installed" });
    expect(ok.severity).toBe("info");
    expect(ok.safeToAutomate).toBe(true);
  });

  function diagInput(over: Partial<DiagnosisInput>): DiagnosisInput {
    return {
      projectDir: "/tmp/does-not-matter",
      timeline: {
        stages: [],
        workflowStartedRaw: UNKNOWN,
        workflowStatus: UNKNOWN,
        workflowCompleted: false,
        notes: [],
      },
      stateContent: "",
      audit: "",
      graphStages: [],
      recordAbsDir: null,
      hooksHealth: { dirExists: false, heartbeats: [], degradedDrops: [] },
      runtimeGraphExists: true,
      markers: { planExists: false, planParseable: null, stopHookDirExists: false },
      ...over,
    };
  }

  const RE_STAGE: GraphStageLite = {
    slug: "reverse-engineering",
    phase: "inception",
    mode: "subagent",
    lead_agent: "aidlc-developer-agent",
    support_agents: ["aidlc-architect-agent"],
  };

  test("12: Rule 2 (ensemble) is inert without a contributions/ dir (Arden r2 #1)", () => {
    // A brownfield project that ran reverse-engineering (subagent + support) but
    // has NO contributions/ dir must NOT get an ensemble-evidence-missing error —
    // the diagnosis is gated on the contributions/ directory actually existing.
    const recordAbsDir = createTestProject();
    created.push(recordAbsDir);
    const findings = runDiagnosis(
      diagInput({
        graphStages: [RE_STAGE],
        recordAbsDir,
        timeline: {
          stages: [
            {
              slug: "reverse-engineering",
              startedRaw: "2026-01-01T00:00:00Z",
              completedRaw: "2026-01-01T01:00:00Z",
              durationMs: 3600000,
              gate: "none",
              revisionCount: null,
              gapFromPrevMs: null,
              abnormal: [],
            },
          ],
          workflowStartedRaw: "2026-01-01T00:00:00Z",
          workflowStatus: "In-Progress",
          workflowCompleted: false,
          notes: [],
        },
      }),
    );
    expect(findings.some((f) => f.id === "ensemble-evidence-missing")).toBe(false);
  });

  test("13: Rule 3 (drift) is scoped to the latest run, not the whole buffer (Arden r2 #2)", () => {
    const state = "- **Status**: In-Progress\n";
    // Whole-buffer audit HAS an old WORKFLOW_COMPLETED, but the LATEST run (after
    // the second WORKFLOW_STARTED) is still in progress → no drift.
    const restarted = diagInput({
      stateContent: state,
      audit: "irrelevant now — Rule 3 reads timeline.workflowCompleted",
      timeline: {
        stages: [],
        workflowStartedRaw: "2026-01-10T00:00:00Z",
        workflowStatus: "In-Progress",
        workflowCompleted: false,
        notes: ["Scoped to the latest of 2 recorded workflow runs; earlier runs are omitted."],
      },
    });
    expect(runDiagnosis(restarted).some((f) => f.id === "state-audit-drift")).toBe(false);

    // Positive control: latest run DID complete but state disagrees → drift fires.
    const torn = diagInput({
      stateContent: state,
      timeline: {
        stages: [],
        workflowStartedRaw: "2026-01-10T00:00:00Z",
        workflowStatus: "In-Progress",
        workflowCompleted: true,
        notes: [],
      },
    });
    expect(runDiagnosis(torn).some((f) => f.id === "state-audit-drift")).toBe(true);
  });

  test("13b: Rule 3 (drift) accepts a completed workflow the person archived", () => {
    const completed = (stateContent: string) =>
      runDiagnosis(diagInput({
        stateContent,
        timeline: {
          stages: [],
          workflowStartedRaw: "2026-01-10T00:00:00Z",
          workflowStatus: "Archived",
          workflowCompleted: true,
          notes: [],
        },
      })).some((f) => f.id === "state-audit-drift");
    expect(completed("- **Status**: Archived\n- **Archived From**: Completed\n")).toBe(false);
    expect(completed("- **Status**: Archived\n- **Archived From**: Running\n")).toBe(true);
  });

  test("14: reconstructTimeline sets workflowCompleted from the latest run only (Arden r2 #2)", () => {
    const audit = [
      "## started 1",
      "**Timestamp**: 2026-01-01T00:00:00Z",
      "**Event**: WORKFLOW_STARTED",
      "",
      "## completed 1",
      "**Timestamp**: 2026-01-01T05:00:00Z",
      "**Event**: WORKFLOW_COMPLETED",
      "",
      "## started 2",
      "**Timestamp**: 2026-01-10T00:00:00Z",
      "**Event**: WORKFLOW_STARTED",
      "",
    ].join("\n");
    // The old completion is in the buffer, but the latest run (started 2) has no
    // completion → workflowCompleted must be false.
    expect(reconstructTimeline(audit, "").workflowCompleted).toBe(false);
  });

  test("14b: a STAGE_STARTED after the completion is a reopened run, not a completed one (#2261)", () => {
    const row = (heading: string, ts: string, event: string, stage?: string) => [
      `## ${heading}`, `**Timestamp**: ${ts}`, `**Event**: ${event}`, ...(stage ? [`**Stage**: ${stage}`] : []), "",
    ];
    // A scope change on finished work started a stage after WORKFLOW_COMPLETED:
    // the run is open again, so Rule 3 must not read Status Running as drift.
    const reopened = [
      ...row("started", "2026-01-01T00:00:00Z", "WORKFLOW_STARTED"),
      ...row("completed", "2026-01-01T05:00:00Z", "WORKFLOW_COMPLETED"),
      ...row("scope", "2026-01-02T00:00:00Z", "SCOPE_CHANGED"),
      ...row("start", "2026-01-02T00:00:01Z", "STAGE_STARTED", "observability-setup"),
    ].join("\n");
    expect(reconstructTimeline(reopened, "").workflowCompleted).toBe(false);
    // The completion is the last lifecycle word: still completed.
    const completed = [
      ...row("started", "2026-01-01T00:00:00Z", "WORKFLOW_STARTED"),
      ...row("start", "2026-01-01T01:00:00Z", "STAGE_STARTED", "deployment-execution"),
      ...row("completed", "2026-01-01T05:00:00Z", "WORKFLOW_COMPLETED"),
    ].join("\n");
    expect(reconstructTimeline(completed, "").workflowCompleted).toBe(true);
  });

  test("15: seedCustomIdentifiers hashes a custom lead_agent in the graph (Arden r2 #6)", () => {
    // A custom (non-core) lead agent must be hashed, not serialized raw. Exercised
    // through the export: build a shipped-graph project, inject a custom lead.
    const proj = createTestProject();
    created.push(proj);
    cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
    const CUSTOM_LEAD = "acme-custom-lead-agent";
    const rgDir = join(proj, "aidlc", "spaces", "default", "intents", INTENT_SLUG);
    mkdirSync(join(rgDir, "audit"), { recursive: true });
    writeFileSync(
      join(proj, "aidlc", "spaces", "default", "intents", "active-intent"),
      `${INTENT_SLUG}\n`,
      "utf-8",
    );
    writeFileSync(
      join(rgDir, "aidlc-state.md"),
      "- **Status**: In-Progress\n\n## Stage Progress\n- [x] intent-capture — EXECUTE\n",
      "utf-8",
    );
    writeFileSync(join(rgDir, "audit", "seed.md"), "## s\n**Event**: WORKFLOW_STARTED\n**Timestamp**: 2026-01-01T00:00:00Z\n", "utf-8");
    writeFileSync(
      join(rgDir, "runtime-graph.json"),
      JSON.stringify({
        stages: [
          { slug: "intent-capture", phase: "ideation", mode: "inline", lead_agent: CUSTOM_LEAD, support_agents: [] },
        ],
      }),
      "utf-8",
    );

    const { bundleDir } = runExport(proj);
    expect(bundleDir).not.toBeNull();
    const normalized = readFileSync(join(bundleDir!, "evidence", "normalized.json"), "utf-8");
    expect(normalized, "custom lead_agent leaked into normalized.json").not.toContain(CUSTOM_LEAD);
    expect(normalized).toContain(`<id:${shortHash(CUSTOM_LEAD)}>`);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("8: ROUTING — the engine carries `--export --output <dir>` into the named doctor command (Arden #1)", () => {
    const outDir = "/tmp/aidlc-export-routing-x";
    // With no project named the engine takes the one it sits in, the dist tree
    // here, and leaves its own folder in it.
    const env = { ...process.env, AIDLC_PROJECT_DIR: freshProject() };
    // The real `/aidlc` path: aidlc-orchestrate `next` parses the flags and emits
    // the terminal print directive naming the exact aidlc-utility.ts command.
    const withExport = spawnSync(
      BUN,
      [ORCH, "next", "--doctor", "--export", "--output", outDir],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env },
    );
    expect(withExport.status).toBe(0);
    const dir = JSON.parse((withExport.stdout ?? "").trim());
    expect(dir.kind).toBe("print");
    expect(dir.message).toContain("doctor --export --output");
    expect(dir.message).toContain(outDir);

    const verbose = spawnSync(BUN, [ORCH, "next", "--doctor", "--verbose"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env,
    });
    expect(verbose.status).toBe(0);
    const verboseDir = JSON.parse((verbose.stdout ?? "").trim());
    expect(verboseDir.kind).toBe("print");
    expect(verboseDir.message).toContain("doctor --verbose");

    const plain = spawnSync(BUN, [ORCH, "next", "--doctor"], {
      timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS),
      encoding: "utf-8",
      env,
    });
    expect(plain.status).toBe(0);
    const plainDir = JSON.parse((plain.stdout ?? "").trim());
    expect(plainDir.kind).toBe("print");
    expect(plainDir.message).toContain(withCopyLaunchOptions("bun .claude/tools/aidlc.ts doctor"));
    expect(plainDir.message).not.toContain("--export");
  });

  test("9: KIRO PARITY - classifyTerminalCommand carries the same allowlisted doctor args", () => {
    const withArgs = classifyTerminalCommand(["--doctor", "--export", "--output", "/tmp/x"]);
    expect(withArgs).toEqual({
      subcommand: "doctor",
      source: "read-only-flag",
      args: ["--export", "--output", "/tmp/x"],
    });
    expect(classifyTerminalCommand(["--doctor", "--verbose"])).toEqual({
      subcommand: "doctor",
      source: "read-only-flag",
      args: ["--verbose"],
    });

    // A bare `--doctor` carries no args (undefined, not an empty array).
    const bare = classifyTerminalCommand(["--doctor"]);
    expect(bare).toEqual({ subcommand: "doctor", source: "read-only-flag" });
    expect(bare?.args).toBeUndefined();
  });

  test("10: SYMLINK CANARY — a symlinked runtime-graph.json input is refused, not followed (Arden #2)", () => {
    const proj = freshProject();
    seedCanaryIntent(proj);

    // Plant a secret-bearing file and symlink the active intent's
    // runtime-graph.json at it. safeRead/isSymlink must refuse the link, so the
    // secret never enters the report.
    const SYMLINK_SECRET = "TOPSECRET_SYMLINK_TARGET";
    const secretTarget = join(proj, "symlink-secret-target.json");
    writeFileSync(
      secretTarget,
      JSON.stringify({ stages: [{ slug: SYMLINK_SECRET, phase: SYMLINK_SECRET }] }),
      "utf-8",
    );
    const rgLink = join(
      proj,
      "aidlc",
      "spaces",
      "default",
      "intents",
      INTENT_SLUG,
      "runtime-graph.json",
    );
    symlinkSync(secretTarget, rgLink);

    const { bundleDir, archivePath, out } = runExport(proj);
    expect(bundleDir).not.toBeNull();

    // (a) No file on disk under the report dir carries the symlink target secret.
    for (const file of walkFiles(bundleDir!)) {
      expect(readFileSync(file, "utf-8"), `${SYMLINK_SECRET} leaked into ${file}`).not.toContain(
        SYMLINK_SECRET,
      );
    }
    // (b) The archive is clean too.
    expect(archivePath, out).not.toBeNull();
    expect(archiveText(archivePath!), `${SYMLINK_SECRET} leaked into the archive`).not.toContain(
      SYMLINK_SECRET,
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("11: CUSTOM-IDENTIFIER CANARY — a non-core stage slug is hashed, never emitted raw (Arden #2)", () => {
    const proj = freshProject();
    // Copy the shipped .claude tree so the shipped stage graph is present and the
    // custom slug is genuinely NOT one of the core slugs (readShippedStageGraph
    // resolves join(projectDir, ".claude", "tools/data/stage-graph.json")).
    cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });

    const CUSTOM_SLUG = "my-custom-secret-stage"; // a slug NOT in the shipped graph
    const recDir = seededRecordDir(proj); // active-intent points here (default fixture record)
    mkdirSync(join(recDir, "audit"), { recursive: true });

    const state = [
      "# AI-DLC State Tracking",
      "",
      "## Project Information",
      "- **Status**: InProgress",
      `- **Current Stage**: ${CUSTOM_SLUG}`,
      "- **State Version**: 8",
      "",
      "## Stage Progress",
      "### CONSTRUCTION PHASE",
      `- [?] ${CUSTOM_SLUG} — EXECUTE`,
      "",
    ].join("\n");
    writeFileSync(join(recDir, "aidlc-state.md"), state, "utf-8");

    // An audit STAGE_STARTED for the custom slug surfaces it on the timeline, so
    // seedCustomIdentifiers seeds it into the redaction context (→ hashed).
    const audit = [
      "## Stage Started",
      "**Timestamp**: 2026-05-19T10:00:00Z",
      "**Event**: STAGE_STARTED",
      `**Stage**: ${CUSTOM_SLUG}`,
      "",
    ].join("\n");
    writeFileSync(join(recDir, "audit", "seed.md"), audit, "utf-8");

    const { bundleDir } = runExport(proj);
    expect(bundleDir).not.toBeNull();

    // The raw custom slug must not appear in the human or machine report — it is
    // hashed to `<id:...>`.
    const reportMd = readFileSync(join(bundleDir!, "report.md"), "utf-8");
    const reportJson = readFileSync(join(bundleDir!, "report.json"), "utf-8");
    const normalized = readFileSync(join(bundleDir!, "evidence", "normalized.json"), "utf-8");
    expect(reportMd, "custom slug leaked into report.md").not.toContain(CUSTOM_SLUG);
    expect(reportJson, "custom slug leaked into report.json").not.toContain(CUSTOM_SLUG);
    expect(normalized, "custom slug leaked into normalized.json").not.toContain(CUSTOM_SLUG);
    // Positive control: the slug was hashed, not merely absent — its exact
    // `<id:<8-hex>>` token appears where the raw slug would have been.
    const expectedId = `<id:${shortHash(CUSTOM_SLUG)}>`;
    expect(reportJson).toContain(expectedId);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("16: repeated stage attempts pair chronologically — a jumped-back stage reads incomplete (Arden r2 #8)", () => {
    // aidlc-jump re-emits STAGE_STARTED after a completion. The CURRENT attempt
    // is the last start; a completion that predates it belongs to an old attempt
    // and must NOT make the stage read completed with a stale duration.
    const audit = [
      "## started 1",
      "**Timestamp**: 2026-01-01T00:00:00Z",
      "**Event**: STAGE_STARTED",
      "**Stage**: alpha",
      "",
      "## completed 1",
      "**Timestamp**: 2026-01-01T01:00:00Z",
      "**Event**: STAGE_COMPLETED",
      "**Stage**: alpha",
      "",
      "## started 2 (jumped back, under re-work)",
      "**Timestamp**: 2026-01-05T00:00:00Z",
      "**Event**: STAGE_STARTED",
      "**Stage**: alpha",
      "",
    ].join("\n");
    const a = reconstructTimeline(audit, "").stages.find((s) => s.slug === "alpha");
    expect(a).toBeDefined();
    // Current attempt has no completion after the latest start → incomplete, no
    // stale duration carried over from the earlier completed attempt.
    expect(a!.abnormal).toContain("incomplete");
    expect(a!.completedRaw).toBe(UNKNOWN);
    expect(a!.durationMs).toBeNull();
    // The latest start (not the first) anchors the attempt.
    expect(a!.startedRaw).toBe("2026-01-05T00:00:00Z");
  });

  test("16b: a stage skipped while its gate was open has no unresolved gate", () => {
    const audit = [
      "## awaiting",
      "**Timestamp**: 2026-01-01T00:00:00Z",
      "**Event**: STAGE_AWAITING_APPROVAL",
      "**Stage**: alpha",
      "",
      "## skipped by a scope change",
      "**Timestamp**: 2026-01-01T01:00:00Z",
      "**Event**: STAGE_SKIPPED",
      "**Stage**: alpha",
      "",
    ].join("\n");
    const alpha = reconstructTimeline(audit, "- [S] alpha \u2014 SKIP\n").stages.find((s) => s.slug === "alpha");
    expect(alpha?.gate).toBe("none");
    const open = reconstructTimeline(audit.split("## skipped")[0], "").stages.find((s) => s.slug === "alpha");
    expect(open?.gate).toBe("unresolved");
  });

  test("16c: a skipped stage reads skipped with its skip time, beside the current stage that reads incomplete", () => {
    // The conditional-skip path records STAGE_STARTED then STAGE_SKIPPED; a jump
    // past a pending stage records STAGE_SKIPPED alone. Neither is unfinished.
    const audit = [
      "## a1\n**Timestamp**: 2026-01-01T00:00:00Z\n**Event**: STAGE_STARTED\n**Stage**: alpha",
      "## a1c\n**Timestamp**: 2026-01-01T01:00:00Z\n**Event**: STAGE_COMPLETED\n**Stage**: alpha",
      "## b1\n**Timestamp**: 2026-01-01T02:00:00Z\n**Event**: STAGE_STARTED\n**Stage**: beta",
      "## b1s\n**Timestamp**: 2026-01-01T02:05:00Z\n**Event**: STAGE_SKIPPED\n**Stage**: beta",
      "## g1s\n**Timestamp**: 2026-01-01T02:06:00Z\n**Event**: STAGE_SKIPPED\n**Stage**: gamma",
      "## d1\n**Timestamp**: 2026-01-01T02:10:00Z\n**Event**: STAGE_STARTED\n**Stage**: delta",
    ].join("\n\n");
    const tl = reconstructTimeline(audit, "");
    const row = (slug: string) => tl.stages.find((s) => s.slug === slug)!;

    expect(row("beta").abnormal).toEqual(["skipped"]);
    expect(row("beta").completedRaw).toBe("2026-01-01T02:05:00Z");
    expect(row("beta").durationMs).toBe(5 * 60 * 1000);
    expect(row("gamma").abnormal).toEqual(["skipped"]);
    expect(row("gamma").completedRaw).toBe("2026-01-01T02:06:00Z");
    expect(row("gamma").startedRaw).toBe(UNKNOWN);
    // The gap to the next stage runs from the skip, not from the last completion.
    expect(row("delta").gapFromPrevMs).toBe(5 * 60 * 1000);
    expect(row("delta").abnormal).toEqual(["incomplete"]);
    expect(row("alpha").abnormal).toEqual([]);

    // A skipped stage started again (a jump back to it) is unfinished again.
    const reopened = `${audit}\n\n## b2\n**Timestamp**: 2026-01-01T03:00:00Z\n**Event**: STAGE_STARTED\n**Stage**: beta`;
    const beta = reconstructTimeline(reopened, "").stages.find((s) => s.slug === "beta")!;
    expect(beta.abnormal).toEqual(["incomplete"]);
    expect(beta.completedRaw).toBe(UNKNOWN);
  });

  test("17: a truncated report.json stays valid JSON (Arden r2 #10)", () => {
    // Force a per-file truncation by seeding a huge audit trail, then assert the
    // machine-readable artifacts still parse (a byte slice would not).
    const proj = freshProject();
    const recDir = seededRecordDir(proj);
    mkdirSync(join(recDir, "audit"), { recursive: true });
    writeFileSync(
      join(recDir, "aidlc-state.md"),
      "# AI-DLC State Tracking\n\n## Project Information\n- **Status**: InProgress\n\n## Stage Progress\n- [?] feasibility — EXECUTE\n",
      "utf-8",
    );
    // ~1.5 MiB of distinct stage events → the normalized/report JSON exceeds the
    // 512 KiB per-file cap and is replaced by a valid-JSON placeholder.
    const blocks: string[] = [];
    for (let i = 0; i < 12000; i++) {
      blocks.push(
        `## e${i}\n**Timestamp**: 2026-01-01T00:00:00Z\n**Event**: STAGE_STARTED\n**Stage**: stage-${i}-abcdefghijklmnop\n`,
      );
    }
    writeFileSync(join(recDir, "audit", "seed.md"), blocks.join("\n"), "utf-8");

    const { bundleDir } = runExport(proj);
    expect(bundleDir).not.toBeNull();
    const reportJson = readFileSync(join(bundleDir!, "report.json"), "utf-8");
    const normalized = readFileSync(join(bundleDir!, "evidence", "normalized.json"), "utf-8");
    // Both must PARSE — a byte-sliced JSON blob would throw here.
    expect(() => JSON.parse(reportJson)).not.toThrow();
    expect(() => JSON.parse(normalized)).not.toThrow();
    // At least one was actually truncated (placeholder carries the marker).
    const manifest = JSON.parse(readFileSync(join(bundleDir!, "manifest.json"), "utf-8"));
    expect(manifest.files.some((f: { truncated: boolean }) => f.truncated)).toBe(true);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("18: a bare --output (no path) errors instead of creating a dir named 'true' (Arden r2 #12)", () => {
    const proj = freshProject();
    const res = spawnSync(
      BUN,
      [UTIL, "doctor", "--export", "--project-dir", proj, "--output"],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: { ...process.env } },
    );
    const combined = `${res.stdout ?? ""}${res.stderr ?? ""}`;
    // The export path reports the error and does not silently create ./true.
    expect(combined).toMatch(/--output requires a directory path/);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("18b: structured modes reject export without appending human prose", () => {
    const proj = freshProject();
    const outDir = join(proj, "out");
    const res = spawnSync(
      BUN,
      [
        CORE_DOCTOR,
        "doctor",
        "--json",
        "--export",
        "--project-dir",
        proj,
        "--output",
        outDir,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: { ...process.env } },
    );
    expect(res.status).toBe(2);
    expect(res.stderr).toBe("");
    expect(JSON.parse(res.stdout ?? "")).toEqual(expect.objectContaining({
      schemaVersion: 1,
      ok: false,
      code: 2,
      status: "usage",
      message: "--export cannot be combined with --json or --quiet",
    }));
    expect(existsSync(outDir)).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("18c: explicit export output must stay inside the selected project", () => {
    const proj = freshProject();
    const outside = freshProject();
    const outDir = join(outside, "doctor-output");
    const res = spawnSync(
      BUN,
      [
        CORE_DOCTOR,
        "doctor",
        "--export",
        "--project-dir",
        proj,
        "--output",
        outDir,
      ],
      { timeout: remainingOperationTimeoutMs(NATIVE_STARTUP_TIMEOUT_MS), encoding: "utf-8", env: { ...process.env } },
    );
    expect(res.status).toBe(2);
    expect(`${res.stdout ?? ""}${res.stderr ?? ""}`).toContain(
      "--output must stay inside the selected project directory",
    );
    expect(existsSync(outDir)).toBe(false);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("19: a malformed runtime graph (non-string support_agents) does not crash the analysis (Arden r3 #2)", () => {
    // support_agents: [42] would reach shortHash(42) -> createHash throws,
    // taking down plain --doctor. readGraphStages filters non-strings.
    const proj = createTestProject();
    created.push(proj);
    cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
    const rec = seededRecordDir(proj);
    mkdirSync(join(rec, "audit"), { recursive: true });
    writeFileSync(
      join(rec, "aidlc-state.md"),
      "- **Status**: In-Progress\n\n## Stage Progress\n- [x] intent-capture — EXECUTE\n",
      "utf-8",
    );
    writeFileSync(
      join(rec, "runtime-graph.json"),
      JSON.stringify({ stages: [{ slug: "intent-capture", phase: "ideation", mode: "inline", lead_agent: "aidlc-product-agent", support_agents: [42, "aidlc-architect-agent"] }] }),
      "utf-8",
    );
    // Must not throw (an uncaught TypeError from createHash on a number crashed
    // the whole run BEFORE any bundle was written). A bundle being produced at
    // all proves the analysis completed; the exit code itself may be non-zero if
    // the bare fixture's legacy env checks fail, which is orthogonal to this
    // crash.
    const run = runExport(proj);
    expect(run.bundleDir, "analysis crashed on a malformed graph — no bundle produced").not.toBeNull();
    expect(() => JSON.parse(readFileSync(join(run.bundleDir!, "report.json"), "utf-8"))).not.toThrow();
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("19b: a refresh that rewrites the stage files does not call the compiled runtime graph out of date", () => {
    // `aidlc config` after an update rewrites <harness>/aidlc-common/stages/*.md
    // while work is open. The runtime compile never reads those files, so a
    // graph older than them is not out of date, and recompiling changes nothing.
    const proj = createTestProject();
    created.push(proj);
    cpSync(AIDLC_SRC, join(proj, ".claude"), { recursive: true });
    const rec = seededRecordDir(proj);
    mkdirSync(join(rec, "audit"), { recursive: true });
    writeFileSync(join(rec, "aidlc-state.md"), "- **Status**: In-Progress\n", "utf-8");
    const graph = join(rec, "runtime-graph.json");
    writeFileSync(graph, JSON.stringify({ workflow_id: "", scope: "", started_at: "", stages: [] }), "utf-8");
    const beforeRefresh = new Date(Date.now() - 60 * 60 * 1000);
    utimesSync(graph, beforeRefresh, beforeRefresh);
    const run = runExport(proj);
    expect(run.bundleDir, run.out).not.toBeNull();
    const report = JSON.parse(readFileSync(join(run.bundleDir!, "report.json"), "utf-8"));
    expect(report.findings.map((f: { id: string }) => f.id)).not.toContain("runtime-graph-stale");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("20: withinProjectRoot boundary uses the platform separator (Arden r3 #3)", () => {
    // The POSIX-observable half of the Windows fix: the containment check must
    // still admit a real nested input and reject a sibling-prefix sibling. A
    // symlinked runtime-graph is already covered by test 10; here we assert the
    // export still reads state on a normal (non-symlinked) nested tree, which
    // would have returned "" if the separator logic regressed.
    const proj = createTestProject();
    created.push(proj);
    const rec = seededRecordDir(proj);
    mkdirSync(join(rec, "audit"), { recursive: true });
    writeFileSync(join(rec, "aidlc-state.md"), "- **Status**: In-Progress\n\n## Stage Progress\n- [?] feasibility — EXECUTE\n", "utf-8");
    writeFileSync(join(rec, "audit", "seed.md"), "## s\n**Event**: STAGE_STARTED\n**Stage**: feasibility\n**Timestamp**: 2026-01-01T00:00:00Z\n", "utf-8");
    const run = runExport(proj);
    expect(run.bundleDir).not.toBeNull();
    const reportJson = JSON.parse(readFileSync(join(run.bundleDir!, "report.json"), "utf-8"));
    // State was actually read (non-empty timeline), proving containment admitted it.
    expect(reportJson.timeline.stages.length).toBeGreaterThan(0);
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("21: redaction catches JSON-escaped and punctuation secrets (Arden r3 #4)", () => {
    const ctx = newRedactionContext("/tmp/proj");
    // JSON-escaped nested form (the shape after JSON.stringify of a nested blob).
    const escaped = redactString('{\\"password\\":\\"hunter2secret\\"}', ctx);
    expect(escaped, "escaped JSON secret leaked").not.toContain("hunter2secret");
    const punct = redactString("password=p@ssw0rd!value", ctx);
    expect(punct, "punctuation secret leaked").not.toContain("p@ssw0rd");
    expect(redactString("token=abcdef123456", ctx)).not.toContain("abcdef123456");
    expect(redactString('"secret": "swordfishXY"', ctx)).not.toContain("swordfishXY");
  });

  test("22: seeded-id redaction is a single pass and prefers the longest overlapping id (Arden r3 #5)", () => {
    const ctx = newRedactionContext("/tmp/proj");
    // Seed two overlapping custom ids short-first; a short-first replacement
    // loop leaks the suffix.
    ctx.idHashes.set("build-auth", shortHash("build-auth"));
    ctx.idHashes.set("build-auth-extra", shortHash("build-auth-extra"));
    const out = redactString("see build-auth-extra here", ctx);
    // Longest-first: the whole id is replaced, no dangling "-extra".
    expect(out).toContain(`<id:${shortHash("build-auth-extra")}>`);
    expect(out).not.toMatch(/<id:[0-9a-f]{8}>-extra/);
  });

  test("23: runtime-graph-missing does not warn on a clean shell with no workflow (Arden r3 #7)", () => {
    // No state, empty timeline, no runtime graph → the warning is a false alarm.
    const findings = runDiagnosis(diagInput({ runtimeGraphExists: false }));
    expect(findings.some((f) => f.id === "runtime-graph-missing")).toBe(false);
    // Positive control: WITH a workflow present, the warning DOES fire.
    const withWf = runDiagnosis(diagInput({ runtimeGraphExists: false, stateContent: "- **Status**: In-Progress\n" }));
    expect(withWf.some((f) => f.id === "runtime-graph-missing")).toBe(true);
  });

  test("23b: the missing-graph remedy names the compiler that writes the file", () => {
    // aidlc-graph.ts compiles stage-graph.json + scope-grid.json and never
    // writes runtime-graph.json; aidlc-runtime.ts does. A remedy naming the
    // former is a no-op for the finding that printed it.
    const missing = runDiagnosis(
      diagInput({ runtimeGraphExists: false, stateContent: "- **Status**: In-Progress\n" }),
    ).find((f) => f.id === "runtime-graph-missing");
    expect(missing).toBeDefined();
    expect(missing?.remedy, "remedy names the runtime compiler")
      .toContain(`${aidlcToolInvocation("runtime")} compile`);
    expect(missing?.remedy, "remedy must not send the user to the stage-graph compiler")
      .not.toContain(aidlcToolInvocation("graph"));
    // What the person reads names their next step, not AI-DLC's hook names.
    expect(missing?.remedy).toContain("AI-DLC's hooks are not running here: doctor's hooks check says what to do.");
    for (const internal of ["rebuild-stage-graph", "harness", "heartbeat"]) {
      expect(missing?.remedy).not.toContain(internal);
    }
  });

  test("23c: runtime-graph-missing still warns with no state when the trail shows a stage ran or the workflow started", () => {
    const row = (event: string, stage?: string): string =>
      ["## x", "**Timestamp**: 2026-05-19T10:00:00Z", `**Event**: ${event}`, ...(stage ? [`**Stage**: ${stage}`] : []), ""].join("\n");
    for (const audit of [row("STAGE_STARTED", "requirements-analysis"), row("STAGE_SKIPPED", "user-stories"), row("WORKFLOW_STARTED")]) {
      const findings = runDiagnosis(diagInput({ runtimeGraphExists: false, timeline: reconstructTimeline(audit, "") }));
      expect(findings.some((f) => f.id === "runtime-graph-missing"), audit).toBe(true);
    }
  });

  describe("stage-level state/audit drift (#1190)", () => {
    const ev = (event: string, stage: string, ts: string, workflow?: string) =>
      `## x\n**Timestamp**: ${ts}\n**Event**: ${event}\n**Stage**: ${stage}` +
      (workflow ? `\n**Workflow**: ${workflow}` : "");
    const state = (lines: string, current = "alpha") =>
      `- **Current Stage**: ${current}\n- **Status**: Running\n\n## Stage Progress\n${lines}`;
    const drift = (over: Partial<DiagnosisInput>) =>
      runDiagnosis(diagInput(over)).filter((f) => f.id === "stage-state-audit-drift");

    test("24: a stage the ledger completed while its checkbox is unchecked is reported", () => {
      const audit = [
        ev("WORKFLOW_STARTED", "alpha", "2026-01-01T00:00:00Z"),
        ev("STAGE_STARTED", "alpha", "2026-01-01T01:00:00Z"),
        ev("STAGE_COMPLETED", "alpha", "2026-01-01T02:00:00Z"),
      ].join("\n\n");
      const found = drift({ audit, stateContent: state("- [ ] alpha — EXECUTE\n") });
      expect(found).toHaveLength(1);
      expect(found[0].evidence).toMatchObject({ completedButPending: ["alpha"] });
    });

    test("25: the #1190 shape (started, never completed, checkbox still unchecked)", () => {
      const audit = [
        ev("WORKFLOW_STARTED", "alpha", "2026-01-01T00:00:00Z"),
        ev("STAGE_STARTED", "build-and-test", "2026-01-01T01:00:00Z"),
      ].join("\n\n");
      const found = drift({
        audit,
        stateContent: state("- [ ] build-and-test — EXECUTE\n", "build-and-test"),
      });
      expect(found).toHaveLength(1);
      expect(found[0].evidence).toMatchObject({ startedButPending: ["build-and-test"] });
    });

    test("26: a backward jump is not drift, since it resets downstream checkboxes on purpose", () => {
      // aidlc-jump resets every stage from the target onward to pending and
      // emits STAGE_JUMPED; the earlier STAGE_COMPLETED rows stay in the buffer.
      const audit = [
        ev("WORKFLOW_STARTED", "alpha", "2026-01-01T00:00:00Z"),
        ev("STAGE_STARTED", "beta", "2026-01-01T01:00:00Z"),
        ev("STAGE_COMPLETED", "beta", "2026-01-01T02:00:00Z"),
        ev("STAGE_JUMPED", "alpha", "2026-01-01T03:00:00Z"),
        ev("STAGE_STARTED", "alpha", "2026-01-01T03:00:01Z"),
      ].join("\n\n");
      expect(
        drift({ audit, stateContent: state("- [-] alpha — EXECUTE\n- [ ] beta — EXECUTE\n") }),
      ).toEqual([]);
    });

    test("27: an isolated single-stage run is not drift, since it never touches the main checkbox", () => {
      const audit = [
        ev("WORKFLOW_STARTED", "alpha", "2026-01-01T00:00:00Z"),
        ev("STAGE_STARTED", "beta", "2026-01-01T01:00:00Z", "single-stage:beta"),
        ev("STAGE_COMPLETED", "beta", "2026-01-01T02:00:00Z", "single-stage:beta"),
      ].join("\n\n");
      expect(
        drift({ audit, stateContent: state("- [-] alpha — EXECUTE\n- [ ] beta — EXECUTE\n") }),
      ).toEqual([]);
    });

    test("28: a repeated slug resolves first-wins, the way setCheckbox flips it", () => {
      const audit = [
        ev("WORKFLOW_STARTED", "alpha", "2026-01-01T00:00:00Z"),
        ev("STAGE_STARTED", "alpha", "2026-01-01T01:00:00Z"),
        ev("STAGE_COMPLETED", "alpha", "2026-01-01T02:00:00Z"),
      ].join("\n\n");
      // Per-unit blocks repeat the slug; the FIRST is the one the engine flips.
      const stateContent = state(
        "Per unit: one\n- [x] alpha — EXECUTE\nPer unit: two\n- [ ] alpha — EXECUTE\n",
      );
      expect(drift({ audit, stateContent })).toEqual([]);
    });

    test("29: Current Stage pointing at an unchecked stage is reported without any ledger", () => {
      const found = runDiagnosis(
        diagInput({ stateContent: state("- [ ] alpha — EXECUTE\n") }),
      ).filter((f) => f.id === "current-stage-not-started");
      expect(found).toHaveLength(1);
      expect(found[0].summary).toContain("alpha");
    });

    test("30: a started stage that left pending is not reported", () => {
      const audit = [
        ev("WORKFLOW_STARTED", "alpha", "2026-01-01T00:00:00Z"),
        ev("STAGE_STARTED", "alpha", "2026-01-01T01:00:00Z"),
      ].join("\n\n");
      const clean = runDiagnosis(
        diagInput({ audit, stateContent: state("- [-] alpha — EXECUTE\n") }),
      ).filter((f) => f.id === "stage-state-audit-drift" || f.id === "current-stage-not-started");
      expect(clean).toEqual([]);
    });

    const DASH = "\u2014";
    const both = (over: Partial<DiagnosisInput>) =>
      runDiagnosis(diagInput(over)).filter(
        (f) => f.id === "stage-state-audit-drift" || f.id === "current-stage-not-started",
      );

    test("31: the #1190 shape reads as one warning that names the exact line to change", () => {
      const audit = [
        ev("WORKFLOW_STARTED", "alpha", "2026-01-01T00:00:00Z"),
        ev("STAGE_STARTED", "build-and-test", "2026-01-01T01:00:00Z"),
      ].join("\n\n");
      const found = both({
        audit,
        stateContent: state(`- [ ] build-and-test ${DASH} EXECUTE\n`, "build-and-test"),
      });
      expect(found.map((f) => f.id)).toEqual(["stage-state-audit-drift"]);
      expect(found[0].summary).toBe(
        "aidlc-state.md shows build-and-test as not started, but the audit log shows it started.",
      );
      expect(found[0].remedy).toContain("change `- [ ] build-and-test` to `- [-] build-and-test`");
    });

    test("32: a stage the audit completed is fixed to [x], not [-]", () => {
      const audit = [
        ev("WORKFLOW_STARTED", "alpha", "2026-01-01T00:00:00Z"),
        ev("STAGE_STARTED", "alpha", "2026-01-01T01:00:00Z"),
        ev("STAGE_COMPLETED", "alpha", "2026-01-01T02:00:00Z"),
      ].join("\n\n");
      const [found] = drift({ audit, stateContent: state(`- [ ] alpha ${DASH} EXECUTE\n`, "beta") });
      expect(found.summary).toContain("the audit log shows it completed");
      expect(found.remedy).toContain("change `- [ ] alpha` to `- [x] alpha`");
    });

    test("33: a team Unit projection checkbox is not compared; a whole-stage checkbox still is", () => {
      // refresh-unit-progress rewrites a per-unit Construction checkbox to [ ]
      // until some unit checkpoints, so under team ownership it is not a record.
      const audit = [
        ev("WORKFLOW_STARTED", "alpha", "2026-01-01T00:00:00Z"),
        ev("STAGE_STARTED", "functional-design", "2026-01-01T01:00:00Z"),
        ev("STAGE_STARTED", "build-and-test", "2026-01-01T02:00:00Z"),
      ].join("\n\n");
      const lines =
        `- [ ] functional-design ${DASH} EXECUTE\n- [ ] build-and-test ${DASH} EXECUTE\n`;
      const team = both({
        audit,
        stateContent: `- **Unit Ownership**: team\n${state(lines, "functional-design")}`,
      });
      expect(team.map((f) => f.id)).toEqual(["stage-state-audit-drift"]);
      expect(team[0].evidence).toMatchObject({ startedButPending: ["build-and-test"] });

      const solo = both({ audit, stateContent: state(lines, "functional-design") });
      expect(solo.map((f) => f.id)).toEqual(["stage-state-audit-drift"]);
      expect(solo[0].evidence).toMatchObject({
        startedButPending: ["functional-design", "build-and-test"],
      });
    });

    test("34: the timeline gate reads a repeated slug first-wins, like the drift rule", () => {
      // The first line is the one setCheckbox flips; a last-wins map read this
      // open gate as "none" off the second, untouched block.
      const audit = [
        ev("WORKFLOW_STARTED", "alpha", "2026-01-01T00:00:00Z"),
        ev("STAGE_STARTED", "alpha", "2026-01-01T01:00:00Z"),
      ].join("\n\n");
      const stateContent = state(
        `Per unit: one\n- [?] alpha ${DASH} EXECUTE\nPer unit: two\n- [ ] alpha ${DASH} EXECUTE\n`,
      );
      const alpha = reconstructTimeline(audit, stateContent).stages.find((s) => s.slug === "alpha");
      expect(alpha?.gate).toBe("unresolved");
    });
  });

  test("35: repeated-stage timeline renders chronologically with no negative gap (Arden r3 #8)", () => {
    // alpha (day1) -> beta (day1) -> alpha jumped back (day5). The day-5 alpha
    // attempt must render AFTER beta, and beta's gap must be non-negative.
    const audit = [
      "## a1\n**Timestamp**: 2026-01-01T00:00:00Z\n**Event**: STAGE_STARTED\n**Stage**: alpha",
      "## a1c\n**Timestamp**: 2026-01-01T01:00:00Z\n**Event**: STAGE_COMPLETED\n**Stage**: alpha",
      "## b1\n**Timestamp**: 2026-01-01T02:00:00Z\n**Event**: STAGE_STARTED\n**Stage**: beta",
      "## b1c\n**Timestamp**: 2026-01-01T03:00:00Z\n**Event**: STAGE_COMPLETED\n**Stage**: beta",
      "## a2\n**Timestamp**: 2026-01-05T00:00:00Z\n**Event**: STAGE_STARTED\n**Stage**: alpha",
    ].join("\n\n");
    const tl = reconstructTimeline(audit, "");
    const order = tl.stages.map((s) => s.slug);
    expect(order.indexOf("beta")).toBeLessThan(order.indexOf("alpha"));
    for (const s of tl.stages) {
      if (s.gapFromPrevMs !== null) expect(s.gapFromPrevMs).toBeGreaterThanOrEqual(0);
    }
  });

  test("36: mergeFindings lifts a failing legacy env check into the exported set (Arden r3 #1)", () => {
    const legacy = [adaptLegacyResult({ pass: false, label: "bun on PATH", fix: "install bun" })];
    const diagnosis = runDiagnosis(diagInput({}));
    const merged = mergeFindings(legacy, diagnosis);
    const envFinding = merged.find((f) => f.severity === "error" && /bun on PATH/i.test(f.summary));
    expect(envFinding).toBeDefined();
  });

  test("37: a secret ending an allowlisted field value keeps normalized.json valid (Arden r4 #2)", () => {
    // Redacting after serializing ate the JSON string's closing quote when a
    // secret-like token ended a field value, corrupting normalized.json. JSON
    // files redact-then-serialize, so the artifact must still parse AND the
    // secret must be gone.
    const proj = freshProject();
    const rec = seededRecordDir(proj);
    mkdirSync(join(rec, "audit"), { recursive: true });
    // Scope is an allowlisted state field; end its value with a secret token.
    writeFileSync(
      join(rec, "aidlc-state.md"),
      "- **Status**: In-Progress\n- **Scope**: rotate the leaked token=abcdef123456\n\n## Stage Progress\n- [?] feasibility — EXECUTE\n",
      "utf-8",
    );
    writeFileSync(join(rec, "audit", "seed.md"), "## s\n**Event**: STAGE_STARTED\n**Stage**: feasibility\n**Timestamp**: 2026-01-01T00:00:00Z\n", "utf-8");
    const { bundleDir } = runExport(proj);
    expect(bundleDir).not.toBeNull();
    const normalizedRaw = readFileSync(join(bundleDir!, "evidence", "normalized.json"), "utf-8");
    const reportRaw = readFileSync(join(bundleDir!, "report.json"), "utf-8");
    // Both machine-readable artifacts still parse (a consumed closing quote broke this).
    expect(() => JSON.parse(normalizedRaw), "normalized.json no longer parses").not.toThrow();
    expect(() => JSON.parse(reportRaw), "report.json no longer parses").not.toThrow();
    // And the secret is actually gone, not merely syntactically intact.
    expect(normalizedRaw).not.toContain("abcdef123456");
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
  test("38: the archive's entries carry no user or group name and keep owner-only modes", () => {
    const proj = freshProject();
    seedCanaryIntent(proj);
    const { bundleDir, archivePath, out } = runExport(proj);
    expect(archivePath, out).not.toBeNull();
    const tar = gunzipSync(readFileSync(archivePath!));
    const top = bundleDir!.split(/[\\/]/).pop()!;
    const field = (h: Buffer, start: number, length: number): string =>
      h.subarray(start, start + length).toString("utf-8").replace(/\0.*$/s, "").trim();
    const seen: string[] = [];
    for (let offset = 0; offset + 512 <= tar.length;) {
      const h = tar.subarray(offset, offset + 512);
      if (h.every((b) => b === 0)) break;
      const name = field(h, 0, 100);
      const prefix = field(h, 345, 155);
      const path = prefix ? `${prefix}/${name}` : name;
      const type = String.fromCharCode(h[156]);
      seen.push(path);
      expect(field(h, 265, 32), `user name in ${path}`).toBe("");
      expect(field(h, 297, 32), `group name in ${path}`).toBe("");
      expect(Number.parseInt(field(h, 108, 8) || "0", 8), `uid of ${path}`).toBe(0);
      expect(Number.parseInt(field(h, 116, 8) || "0", 8), `gid of ${path}`).toBe(0);
      expect(Number.parseInt(field(h, 100, 8), 8), `mode of ${path}`).toBe(type === "5" ? 0o700 : 0o600);
      const size = Number.parseInt(field(h, 124, 12) || "0", 8);
      offset += 512 + Math.ceil(size / 512) * 512;
    }
    expect(seen.sort()).toEqual(
      [top, `${top}/evidence`, `${top}/evidence/normalized.json`, `${top}/manifest.json`, `${top}/report.json`, `${top}/report.md`].sort(),
    );
    for (const e of readTarGz(archivePath!).filter((x) => x.type === "file")) {
      expect(e.data.toString("utf-8"), e.path).toBe(readFileSync(join(bundleDir!, e.path.slice(top.length + 1)), "utf-8"));
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("39: the shared report counts stale pin registrations and leaves other projects' folders out", () => {
    const proj = freshProject();
    const installRoot = join(proj, "zz-install-root");
    mkdirSync(installRoot, { recursive: true });
    writeFileSync(join(installRoot, "active-version"), "2.11.5\n", "utf-8");
    const others = [
      join(homedir(), "zz-moved-away", "orchid-ledger"),
      join(proj, "zz-gone", "quartz-planner"),
      join(proj, "zz-gone", "saffron-kiosk"),
    ];
    writeFileSync(join(installRoot, "pins.json"), JSON.stringify(Object.fromEntries(others.map((p) => [p, "2.11.5"]))), "utf-8");
    const { bundleDir, archivePath, out } = runExport(proj, UTIL, { AIDLC_INSTALL_ROOT: installRoot });
    expect(bundleDir, out).not.toBeNull();
    // The person at the terminal still sees which registrations to heal.
    expect(out).toContain(`Project pin registry: stale registrations: ${others.slice().sort().join(", ")}`);
    const report = JSON.parse(readFileSync(join(bundleDir!, "report.json"), "utf-8")) as { findings: { id: string; summary: string }[] };
    expect(report.findings.find((f) => f.id === "project-pin-registry")?.summary).toBe("Project pin registry: 3 stale registration(s)");
    expect(readFileSync(join(bundleDir!, "report.md"), "utf-8")).toContain("Project pin registry: 3 stale registration(s)");
    const shared = [...walkFiles(bundleDir!).map((f) => readFileSync(f, "utf-8")), archiveText(archivePath!)];
    for (const name of ["zz-moved-away", "orchid-ledger", "quartz-planner", "saffron-kiosk"]) {
      for (const body of shared) expect(body, `${name} leaked into the export`).not.toContain(name);
    }

    writeFileSync(join(installRoot, "pins.json"), "{not json", "utf-8");
    const malformed = runExport(freshProject(), UTIL, { AIDLC_INSTALL_ROOT: installRoot });
    expect(malformed.bundleDir, malformed.out).not.toBeNull();
    const malformedReport = JSON.parse(readFileSync(join(malformed.bundleDir!, "report.json"), "utf-8")) as { findings: { id: string; summary: string }[] };
    expect(malformedReport.findings.find((f) => f.id === "project-pin-registry")?.summary).toBe(
      "Project pin registry: stale registrations: <malformed pins.json>",
    );
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);

  test("40: the shared report says a workflow was run in other clones and leaves their machine names out", () => {
    const proj = freshProject();
    seedCanaryIntent(proj);
    const auditDir = join(proj, "aidlc", "spaces", "default", "intents", INTENT_SLUG, "audit");
    rmSync(join(auditDir, "seed.md"));
    const hosts = ["zz-orchid-laptop", "zz-quartz-desktop"];
    hosts.forEach((host, i) => {
      writeFileSync(
        join(auditDir, `${host}-0a1b2c3d4e5${i}.md`),
        `## Stage Started\n**Timestamp**: 2026-05-19T1${i}:00:00Z\n**Event**: STAGE_STARTED\n**Stage**: feasibility\n`,
        "utf-8",
      );
    });
    const { bundleDir, archivePath, out } = runExport(proj);
    expect(bundleDir, out).not.toBeNull();
    // The person at the terminal still sees which machines to check.
    expect(out).toContain(`This workflow was run in other clones (${hosts.join(", ")}); this clone has no hook record for it yet`);
    const summary = "This workflow was run in other clones; this clone has no hook record for it yet";
    const report = JSON.parse(readFileSync(join(bundleDir!, "report.json"), "utf-8")) as { findings: { id: string; summary: string }[] };
    expect(report.findings.find((f) => f.id === "this-workflow-was-run-in-other-clones")?.summary).toBe(summary);
    expect(readFileSync(join(bundleDir!, "report.md"), "utf-8")).toContain(summary);
    const shared = [...walkFiles(bundleDir!).map((f) => readFileSync(f, "utf-8")), archiveText(archivePath!)];
    for (const host of hosts) {
      for (const body of shared) expect(body, `${host} leaked into the export`).not.toContain(host);
    }
  }, NATIVE_FIXTURE_SETUP_TIMEOUT_MS);
});
